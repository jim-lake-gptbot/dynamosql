import { assert } from 'chai';
import { randomUUID } from 'node:crypto';
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib';

import * as DynamoSQL from '../../src/callbacks';
import { createDynamoDB } from '../../src/lib/dynamodb';
import { findTable } from '../../src/lib/engine/mvcc/catalog';
import {
  MVCC_TABLES,
  allocateId,
  createTableAndWait,
  readAttr,
  readSnapshot,
  tableEncoders,
} from '../../src/lib/engine/mvcc/storage';
import { encodeRow } from '../../src/lib/engine/mvcc/values';
import {
  changeJson,
  declaredDataKey,
  secondaryWrites,
} from '../../src/lib/engine/mvcc/write';
import { escapeIdentifier, escapeValue } from '../../src/tools/dynamodb_helper';
import { testNamespace } from '../test_namespace';

import type { CellRow } from '../../src/lib/engine/index';
import type { MvccContext } from '../../src/lib/engine/mvcc/storage';
import type { Session } from '../../src/session';
import type { ItemRecord } from '../../src/tools/dynamodb_helper';
import type { SchemaCatalog } from '@dynamodb/mvcc-types';

type CatalogTable = SchemaCatalog['databases'][number]['tables'][number];

const DB = 'mvcc_vacuum_suite';
const OTHER_DB = 'mvcc_vacuum_other';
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
      const retryable = err instanceof Error && RETRY_PATTERN.test(err.message);
      if (!retryable || attempt >= 20) {
        throw err;
      }
    }
  }
}

function num(item: ItemRecord | undefined, name: string): number {
  return readAttr(item, name, name, 'N');
}

function withValue(items: ItemRecord[], name: string, value: number) {
  return items.filter((item) => item[name]?.N === String(value));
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
  let ctx: MvccContext;

  before(async function () {
    if (!process.env.TEST_RUN_SLOW) {
      return this.skip();
    }
    conn = DynamoSQL.createConnection({ namespace }) as Session;
    ctx = { dynamodb: dynamo, session: conn };
    await runQuery(conn, `CREATE DATABASE IF NOT EXISTS ${DB}`);
    await runQuery(conn, `CREATE DATABASE IF NOT EXISTS ${OTHER_DB}`);
    await ageStrayStagedTransactions();
  });

  after(async function () {
    if (!process.env.TEST_RUN_SLOW) {
      return;
    }
    try {
      await runQuery(conn, `DROP DATABASE IF EXISTS ${OTHER_DB}`);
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

  async function tableDef(name: string, database = DB): Promise<CatalogTable> {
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
        readAttr(schema, '__mvcc_schema', 'payload_zstd', 'B')
      ).toString('utf8')
    ) as SchemaCatalog;
    const table = catalog.databases
      .find((d) => d.name === database)
      ?.tables.find((t) => t.name === name);
    if (table === undefined) {
      throw new Error(`catalog has no table ${database}.${name}`);
    }
    return table;
  }

  async function dataRows(table: CatalogTable): Promise<ItemRecord[]> {
    return dynamo.queryQL({
      sql: `SELECT * FROM "_${table.dynamodb_table}"`,
      consistent: true,
    });
  }

  async function indexRows(table: CatalogTable): Promise<ItemRecord[]> {
    const names = table.indexes.flatMap((i) =>
      'dynamodb_table' in i ? [`_${i.dynamodb_table}`] : []
    );
    const lists = await Promise.all(
      names.map((name) =>
        dynamo.queryQL({ sql: `SELECT * FROM "${name}"`, consistent: true })
      )
    );
    return lists.flat();
  }

  async function existingPhysical(table: CatalogTable): Promise<string[]> {
    const names = [table.dynamodb_table];
    for (const index of table.indexes) {
      if ('dynamodb_table' in index) {
        names.push(index.dynamodb_table);
      }
    }
    const existing = new Set(await dynamo.getTableList());
    return names.filter((name) => existing.has(`_${name}`));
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

  async function createTable(
    name: string,
    body: string,
    database = DB
  ): Promise<void> {
    await runQuery(conn, `DROP TABLE IF EXISTS ${database}.${name}`);
    await runQuery(
      conn,
      `CREATE TABLE ${database}.${name} (${body}) ENGINE=mvcc`
    );
  }

  async function optimize(
    table: string,
    database = DB
  ): Promise<Record<string, unknown>[]> {
    return runQuery(conn, `OPTIMIZE TABLE ${database}.${table}`);
  }

  async function viewOf(table: string, lookups: string[]): Promise<number[][]> {
    const views: number[][] = [
      ids(await runQuery(conn, `SELECT id FROM ${DB}.${table}`)),
    ];
    for (const where of lookups) {
      views.push(
        ids(
          await runQuery(conn, `SELECT id FROM ${DB}.${table} WHERE ${where}`)
        )
      );
    }
    return views;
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

  async function setLastAlive(tx: number, lastAlive: number): Promise<void> {
    await dynamo.transactionQL({
      list: [
        {
          sql: `UPDATE "__mvcc_transaction" SET last_alive = ${lastAlive} WHERE tx_domain = ${escapeValue(DOMAIN)} AND tx_id = ${tx}`,
        },
      ],
    });
  }

  async function ageStrayStagedTransactions(): Promise<void> {
    const state = await stateRow();
    const floor = num(state, 'none_uncommitted_below_tx_id');
    const highest = num(state, 'highest_committed_tx_id');
    const rows = await dynamo.queryQL({
      sql: `SELECT tx_id, parent_tx_id, last_alive, invalidated FROM "__mvcc_transaction" WHERE tx_domain = '${DOMAIN}' AND tx_id BETWEEN ${floor} AND ${highest}`,
      consistent: true,
    });
    const parents = new Map<number, number>();
    for (const row of rows) {
      parents.set(num(row, 'tx_id'), num(row, 'parent_tx_id'));
    }
    const chain = new Set<number>();
    for (let cursor = num(state, 'head_tx_id'); cursor > floor;) {
      chain.add(cursor);
      const parent = parents.get(cursor);
      if (parent === undefined) {
        break;
      }
      cursor = parent;
    }
    const cutoff = nowSeconds() - STALE_AGE_SECONDS;
    for (const row of rows) {
      const tx = num(row, 'tx_id');
      if (
        !chain.has(tx) &&
        tx !== highest &&
        row.invalidated?.BOOL !== true &&
        num(row, 'last_alive') > cutoff
      ) {
        await setLastAlive(tx, cutoff);
      }
    }
  }

  async function tablesExist(names: string[]): Promise<string[]> {
    const found: string[] = [];
    for (const name of names) {
      try {
        const desc = await dynamo.getTable(`_${name}`);
        if (desc.Table?.TableStatus !== 'DELETING') {
          found.push(name);
        }
      } catch (err) {
        if (!(err instanceof Error && err.message === 'resource_not_found')) {
          throw err;
        }
      }
    }
    return found;
  }

  async function stageInsert(
    table: string,
    cells: CellRow,
    lastAlive: number
  ): Promise<number> {
    const snapshot = await readSnapshot(ctx);
    if (snapshot === undefined) {
      throw new Error('mvcc state is missing');
    }
    const def = findTable(snapshot.catalog, DB, table);
    const encoders = def === undefined ? undefined : tableEncoders.get(def);
    if (def === undefined || encoders === undefined) {
      throw new Error(`cannot stage a write to ${table}`);
    }
    let writes: { table: string; item: ItemRecord }[] = [];
    const tx = await allocateId(ctx, MVCC_TABLES.transaction, 'tx_id', (id) => {
      const row = encodeRow(def, cells);
      const dataKey = declaredDataKey(encoders, row);
      const secondary = secondaryWrites(
        def,
        snapshot,
        encoders,
        row,
        id,
        dataKey,
        'insert'
      );
      const changes = [
        changeJson(
          'insert',
          def,
          def.dynamodb_table,
          { [dataKey.name]: dataKey.attr },
          row
        ),
        ...secondary.changes,
      ];
      writes = [
        {
          table: `_${def.dynamodb_table}`,
          item: {
            [dataKey.name]: dataKey.attr,
            TX_ID: { N: String(id) },
            ...row,
          },
        },
        ...secondary.rows,
      ];
      const manifest = `{"overflow":false,"changes":[${changes.join(',')}]}`;
      return {
        tx_domain: { S: DOMAIN },
        tx_id: { N: String(id) },
        tx_uuid: { S: randomUUID() },
        last_alive: { N: String(lastAlive) },
        parent_tx_id: { N: String(snapshot.head) },
        schema_id: { N: String(snapshot.schemaId) },
        payload_zstd: { B: zstdCompressSync(Buffer.from(manifest)) },
      };
    });
    for (const write of writes) {
      await putItem(write.table, write.item);
    }
    return tx;
  }

  async function stageCreateTable(
    name: string,
    lastAlive: number
  ): Promise<{ tx: number; physical: string }> {
    const snapshot = await readSnapshot(ctx);
    if (snapshot === undefined) {
      throw new Error('mvcc state is missing');
    }
    const physical = `${name}_${randomUUID().replaceAll('-', '')}`;
    const intent = changeJsonCreate(physical);
    const tx = await allocateId(
      ctx,
      MVCC_TABLES.transaction,
      'tx_id',
      (id) => ({
        tx_domain: { S: DOMAIN },
        tx_id: { N: String(id) },
        tx_uuid: { S: randomUUID() },
        last_alive: { N: String(lastAlive) },
        parent_tx_id: { N: String(snapshot.head) },
        schema_id: { N: String(snapshot.schemaId) },
        payload_zstd: {
          B: zstdCompressSync(
            Buffer.from(`{"overflow":false,"changes":[${intent}]}`)
          ),
        },
      })
    );
    await createTableAndWait(ctx, `_${physical}`, [{ name: 'id', type: 'N' }]);
    return { tx, physical };
  }

  function changeJsonCreate(physical: string): string {
    return JSON.stringify({
      kind: 'create_table',
      table_uuid: randomUUID(),
      dynamodb_table: physical,
    });
  }

  let paddingId = 100000;

  async function padUntilHighestPasses(
    tx: number,
    table: string
  ): Promise<void> {
    while ((await highestTxId()) <= tx) {
      paddingId++;
      await runQuery(
        conn,
        `INSERT INTO ${DB}.${table} VALUES (${paddingId}, 0)`
      );
    }
  }

  it('one run keeps only the latest version per identity and removes tombstone-only identities', async function () {
    await createTable(
      'v_cycle',
      'id INT PRIMARY KEY, u INT, k INT, UNIQUE KEY uk (u), KEY ik (k)'
    );
    await runQuery(conn, `INSERT INTO ${DB}.v_cycle VALUES (1, 10, 5)`);
    await runQuery(conn, `DELETE FROM ${DB}.v_cycle WHERE id = 1`);
    await runQuery(conn, `INSERT INTO ${DB}.v_cycle VALUES (1, 10, 5)`);
    await runQuery(conn, `DELETE FROM ${DB}.v_cycle WHERE id = 1`);
    await runQuery(conn, `INSERT INTO ${DB}.v_cycle VALUES (1, 10, 5)`);
    await runQuery(conn, `INSERT INTO ${DB}.v_cycle VALUES (2, 20, 5)`);
    await runQuery(conn, `DELETE FROM ${DB}.v_cycle WHERE id = 2`);
    await runQuery(conn, `INSERT INTO ${DB}.v_cycle VALUES (3, 30, 5)`);

    const lookups = ['id = 1', 'id = 2', 'id = 3', 'u = 10', 'k = 5'];
    const table = await tableDef('v_cycle');
    const before = await viewOf('v_cycle', lookups);
    const dataBefore = await dataRows(table);

    assert.deepEqual(await optimize('v_cycle'), [
      {
        Table: `${DB}.v_cycle`,
        Op: 'optimize',
        Msg_type: 'status',
        Msg_text: 'OK',
      },
    ]);
    assert.equal(await floorTxId(), await highestTxId());
    assert.deepEqual(await viewOf('v_cycle', lookups), before);
    assert.deepEqual(before[0], [1, 3]);

    const data = await dataRows(table);
    assert.isBelow(data.length, dataBefore.length);
    assert.lengthOf(withValue(data, 'id', 1), 1);
    assert.lengthOf(withValue(data, 'id', 2), 0);
    assert.lengthOf(withValue(data, 'id', 3), 1);

    const index = await indexRows(table);
    assert.lengthOf(withValue(index, 'u', 10), 1);
    assert.lengthOf(withValue(index, 'u', 20), 0);
    assert.lengthOf(
      index.filter((r) => r.k?.N === '5' && r.id?.N === '2'),
      0
    );
  });

  it('versions kept by an earlier OPTIMIZE are removed by a later run after more writes', async function () {
    await createTable('v_cross', 'id INT PRIMARY KEY, v INT, KEY kv (v)');
    await runQuery(conn, `INSERT INTO ${DB}.v_cross VALUES (1, 1)`);
    await runQuery(conn, `DELETE FROM ${DB}.v_cross WHERE id = 1`);
    await runQuery(conn, `INSERT INTO ${DB}.v_cross VALUES (1, 2)`);
    const table = await tableDef('v_cross');

    await optimize('v_cross');
    const kept = num(
      requireRow(
        withValue(await dataRows(table), 'id', 1),
        'first run survivor'
      ),
      'TX_ID'
    );

    await runQuery(conn, `DELETE FROM ${DB}.v_cross WHERE id = 1`);
    await runQuery(conn, `INSERT INTO ${DB}.v_cross VALUES (1, 3)`);
    const before = await viewOf('v_cross', ['id = 1', 'v = 3']);

    await optimize('v_cross');
    assert.deepEqual(await viewOf('v_cross', ['id = 1', 'v = 3']), before);
    assert.lengthOf(
      (await dataRows(table)).filter((r) => num(r, 'TX_ID') === kept),
      0
    );
    assert.lengthOf(
      (await indexRows(table)).filter((r) => r.v?.N === '2' && r.id?.N === '1'),
      0
    );
  });

  it('a non-unique index value shared by several primary keys loses only the superseded entries of the reinserted key', async function () {
    await createTable('v_share', 'id INT PRIMARY KEY, k INT, KEY ik (k)');
    await runQuery(conn, `INSERT INTO ${DB}.v_share VALUES (1, 5)`);
    await runQuery(conn, `INSERT INTO ${DB}.v_share VALUES (2, 5)`);
    await runQuery(conn, `INSERT INTO ${DB}.v_share VALUES (3, 5)`);
    await runQuery(conn, `DELETE FROM ${DB}.v_share WHERE id = 1`);
    await runQuery(conn, `INSERT INTO ${DB}.v_share VALUES (1, 5)`);
    const table = await tableDef('v_share');
    function entriesFor(index: ItemRecord[], id: number): number {
      return index.filter((r) => r.k?.N === '5' && r.id?.N === String(id))
        .length;
    }

    const beforeOne = entriesFor(await indexRows(table), 1);
    const beforeTwo = entriesFor(await indexRows(table), 2);
    const beforeThree = entriesFor(await indexRows(table), 3);
    assert.isAbove(beforeOne, 1);

    await optimize('v_share');
    const after = await indexRows(table);
    assert.equal(entriesFor(after, 1), 1);
    assert.equal(entriesFor(after, 2), beforeTwo);
    assert.equal(entriesFor(after, 3), beforeThree);
    assert.deepEqual(await viewOf('v_share', ['k = 5']), [
      [1, 2, 3],
      [1, 2, 3],
    ]);
  });

  it('more than one window of transactions is cleaned completely', async function () {
    await createTable('v_many', 'id INT PRIMARY KEY, v INT, KEY kv (v)');
    for (let i = 1; i <= 60; i++) {
      await runQuery(conn, `INSERT INTO ${DB}.v_many VALUES (${i}, ${i})`);
      await runQuery(conn, `DELETE FROM ${DB}.v_many WHERE id = ${i}`);
    }
    await runQuery(conn, `INSERT INTO ${DB}.v_many VALUES (1000, 1000)`);
    assert.isAbove(await highestTxId(), 100);

    await optimize('v_many');
    assert.deepEqual(await viewOf('v_many', ['id = 1000', 'id = 1']), [
      [1000],
      [1000],
      [],
    ]);
    assert.equal(await floorTxId(), await highestTxId());
    const table = await tableDef('v_many');
    const data = await dataRows(table);
    assert.lengthOf(
      data.filter((r) => num(r, 'id') <= 60),
      0
    );
    assert.lengthOf(withValue(data, 'id', 1000), 1);
    assert.lengthOf(
      (await indexRows(table)).filter((r) => num(r, 'v') <= 60),
      0
    );
  });

  it('a reader lease keeps the version visible at its head and is reclaimed after the lease is deleted', async function () {
    await createTable('v_lease', 'id INT PRIMARY KEY, v INT');
    await runQuery(conn, `INSERT INTO ${DB}.v_lease VALUES (1, 1)`);
    const leased = await headTxId();
    await runQuery(conn, `DELETE FROM ${DB}.v_lease WHERE id = 1`);
    await runQuery(conn, `INSERT INTO ${DB}.v_lease VALUES (1, 2)`);
    await runQuery(conn, `DELETE FROM ${DB}.v_lease WHERE id = 1`);
    await runQuery(conn, `INSERT INTO ${DB}.v_lease VALUES (1, 3)`);
    const table = await tableDef('v_lease');
    const before = await viewOf('v_lease', ['id = 1']);

    const leaseKey = randomUUID();
    await putLease(leaseKey, leased, nowSeconds() + 600);
    try {
      await optimize('v_lease');
      assert.isAtMost(await floorTxId(), leased);
      assert.deepEqual(await viewOf('v_lease', ['id = 1']), before);
      assert.lengthOf(
        (await dataRows(table)).filter((r) => num(r, 'TX_ID') === leased),
        1
      );

      await deleteLease(leaseKey);
      await optimize('v_lease');
      assert.deepEqual(await viewOf('v_lease', ['id = 1']), before);
      assert.lengthOf(
        (await dataRows(table)).filter((r) => num(r, 'TX_ID') === leased),
        0
      );
    } finally {
      await deleteLease(leaseKey);
    }
  });

  it('an expired reader lease is deleted by OPTIMIZE', async function () {
    await createTable('v_expired', 'id INT PRIMARY KEY, v INT');
    await runQuery(conn, `INSERT INTO ${DB}.v_expired VALUES (1, 1)`);
    const leaseKey = randomUUID();
    await putLease(leaseKey, await headTxId(), nowSeconds() - 100);

    await optimize('v_expired');
    assert.isFalse(await leaseExists(leaseKey));
  });

  it('a stale staged transaction is fenced and its manifest rows are removed', async function () {
    await createTable(
      'v_stale',
      'id INT PRIMARY KEY, v VARCHAR(20), KEY kv (v)'
    );
    await runQuery(conn, `INSERT INTO ${DB}.v_stale VALUES (1, 'a')`);
    const table = await tableDef('v_stale');
    const staged = await stageInsert(
      'v_stale',
      { id: 100, v: 'orphan' },
      nowSeconds() - STALE_AGE_SECONDS
    );
    await padUntilHighestPasses(staged, 'v_stale');
    assert.lengthOf(
      (await dataRows(table)).filter((r) => num(r, 'TX_ID') === staged),
      1
    );
    const lookups = ['id = 1', 'id = 100'];
    const before = await viewOf('v_stale', lookups);

    await optimize('v_stale');
    assert.isTrue((await txRecord(staged)).invalidated?.BOOL === true);
    assert.deepEqual(await viewOf('v_stale', lookups), before);
    assert.lengthOf(
      (await dataRows(table)).filter((r) => num(r, 'TX_ID') === staged),
      0
    );
    assert.lengthOf(
      (await indexRows(table)).filter((r) => num(r, 'TX_ID') === staged),
      0
    );
    assert.isAbove(await floorTxId(), staged);
  });

  it('a fresh staged transaction is not fenced or cleaned until it ages', async function () {
    const table = await tableDef('v_stale');
    const fresh = await stageInsert(
      'v_stale',
      { id: 300, v: 'fresh' },
      nowSeconds()
    );
    await padUntilHighestPasses(fresh, 'v_stale');
    const before = await viewOf('v_stale', ['id = 300']);

    await optimize('v_stale');
    assert.isUndefined((await txRecord(fresh)).invalidated?.BOOL);
    assert.lengthOf(
      (await dataRows(table)).filter((r) => num(r, 'TX_ID') === fresh),
      1
    );
    assert.isAtMost(await floorTxId(), fresh);
    assert.deepEqual(await viewOf('v_stale', ['id = 300']), before);

    await setLastAlive(fresh, nowSeconds() - STALE_AGE_SECONDS);
    await optimize('v_stale');
    assert.isTrue((await txRecord(fresh)).invalidated?.BOOL === true);
    assert.lengthOf(
      (await dataRows(table)).filter((r) => num(r, 'TX_ID') === fresh),
      0
    );
    assert.isAbove(await floorTxId(), fresh);
  });

  it('running OPTIMIZE twice leaves the physical items and the floor unchanged', async function () {
    await createTable('v_idem', 'id INT PRIMARY KEY, v INT, KEY iv (v)');
    await runQuery(conn, `INSERT INTO ${DB}.v_idem VALUES (1, 1)`);
    await runQuery(conn, `INSERT INTO ${DB}.v_idem VALUES (2, 2)`);
    await runQuery(conn, `DELETE FROM ${DB}.v_idem WHERE id = 2`);
    await runQuery(conn, `INSERT INTO ${DB}.v_idem VALUES (3, 3)`);
    const table = await tableDef('v_idem');

    await optimize('v_idem');
    async function snapshot(): Promise<{ floor: number; items: string[] }> {
      return {
        floor: await floorTxId(),
        items: [...(await dataRows(table)), ...(await indexRows(table))]
          .map((r) => JSON.stringify(r))
          .sort(),
      };
    }
    const first = await snapshot();

    assert.deepEqual(await optimize('v_idem'), [
      {
        Table: `${DB}.v_idem`,
        Op: 'optimize',
        Msg_type: 'status',
        Msg_text: 'OK',
      },
    ]);
    assert.deepEqual(await snapshot(), first);
  });

  it('a table dropped after writes does not block OPTIMIZE of another table', async function () {
    await createTable('v_drop', 'id INT PRIMARY KEY, v INT, KEY kv (v)');
    await runQuery(conn, `INSERT INTO ${DB}.v_drop VALUES (1, 1)`);
    await runQuery(conn, `DELETE FROM ${DB}.v_drop WHERE id = 1`);
    await runQuery(conn, `INSERT INTO ${DB}.v_drop VALUES (1, 2)`);
    await runQuery(conn, `DROP TABLE ${DB}.v_drop`);

    await createTable('v_live', 'id INT PRIMARY KEY, v INT');
    await runQuery(conn, `INSERT INTO ${DB}.v_live VALUES (1, 1)`);
    await runQuery(conn, `DELETE FROM ${DB}.v_live WHERE id = 1`);
    await runQuery(conn, `INSERT INTO ${DB}.v_live VALUES (1, 2)`);

    assert.deepEqual(await optimize('v_live'), [
      {
        Table: `${DB}.v_live`,
        Op: 'optimize',
        Msg_type: 'status',
        Msg_text: 'OK',
      },
    ]);
    assert.deepEqual(await viewOf('v_live', ['id = 1']), [[1], [1]]);
  });

  it('a dropped table keeps its physical tables while a lease is below the DROP, and OPTIMIZE removes them after the lease is deleted', async function () {
    await createTable('v_keep_hold', 'id INT PRIMARY KEY');
    await createTable('v_keep', 'id INT PRIMARY KEY, v INT, KEY kv (v)');
    await runQuery(conn, `INSERT INTO ${DB}.v_keep VALUES (1, 1)`);
    const physical = await existingPhysical(await tableDef('v_keep'));
    assert.isAbove(physical.length, 0);

    const leaseKey = randomUUID();
    await putLease(leaseKey, await headTxId(), nowSeconds() + 600);
    try {
      await runQuery(conn, `DROP TABLE ${DB}.v_keep`);
      assert.deepEqual(
        await tablesExist(physical),
        physical.map((n) => n)
      );

      await optimize('v_keep_hold');
      assert.deepEqual(await tablesExist(physical), physical);

      await deleteLease(leaseKey);
      await createTable('v_keep_next', 'id INT PRIMARY KEY');
      await optimize('v_keep_next');
      assert.deepEqual(await tablesExist(physical), []);
    } finally {
      await deleteLease(leaseKey);
    }
  });

  it('a dropped table whose physical tables survive DROP is removed by OPTIMIZE once the lease is gone', async function () {
    await createTable('v_ddl', 'id INT PRIMARY KEY, v INT, KEY kv (v)');
    await runQuery(conn, `INSERT INTO ${DB}.v_ddl VALUES (1, 1)`);
    const physical = await existingPhysical(await tableDef('v_ddl'));
    assert.isAbove(physical.length, 0);

    const leaseKey = randomUUID();
    await putLease(leaseKey, await headTxId(), nowSeconds() + 600);
    try {
      await runQuery(conn, `DROP TABLE ${DB}.v_ddl`);
      assert.deepEqual(
        await tablesExist(physical),
        physical.map((n) => n)
      );
    } finally {
      await deleteLease(leaseKey);
    }

    await createTable('v_ddl_next', 'id INT PRIMARY KEY');
    await optimize('v_ddl_next');
    assert.deepEqual(await tablesExist(physical), []);
  });

  it('a fenced staged DDL transaction with a create_table intent has its provisioned table removed by OPTIMIZE', async function () {
    await createTable('v_pad', 'id INT PRIMARY KEY, v INT');
    const staged = await stageCreateTable(
      'v_orphan_ddl',
      nowSeconds() - STALE_AGE_SECONDS
    );
    assert.lengthOf(await tablesExist([staged.physical]), 1);
    await padUntilHighestPasses(staged.tx, 'v_pad');

    await optimize('v_pad');
    assert.isTrue((await txRecord(staged.tx)).invalidated?.BOOL === true);
    assert.deepEqual(await tablesExist([staged.physical]), []);
  });

  it('concurrent OPTIMIZE calls with inserts, deletes, and reads leave the visible rows equal to the committed model', async function () {
    await createTable('v_conc', 'id INT PRIMARY KEY, n INT, KEY kn (n)');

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
    async function optimizer(): Promise<void> {
      await withConnection(async (c) => {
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

  it('OPTIMIZE of several tables returns one OK row per table in statement order', async function () {
    await createTable('v_multi_a', 'id INT PRIMARY KEY, v INT');
    await createTable('v_multi_b', 'id INT PRIMARY KEY, v INT');
    await runQuery(conn, `INSERT INTO ${DB}.v_multi_a VALUES (1, 1)`);

    assert.deepEqual(
      await runQuery(conn, `OPTIMIZE TABLE ${DB}.v_multi_a, ${DB}.v_multi_b`),
      [
        {
          Table: `${DB}.v_multi_a`,
          Op: 'optimize',
          Msg_type: 'status',
          Msg_text: 'OK',
        },
        {
          Table: `${DB}.v_multi_b`,
          Op: 'optimize',
          Msg_type: 'status',
          Msg_text: 'OK',
        },
      ]
    );
  });

  it('OPTIMIZE on a table that does not exist returns error and failure rows', async function () {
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

  it('OPTIMIZE of a table in one database also vacuums superseded versions of a table in another database', async function () {
    await createTable('v_other', 'id INT PRIMARY KEY, v INT', OTHER_DB);
    await runQuery(conn, `INSERT INTO ${OTHER_DB}.v_other VALUES (1, 1)`);
    await runQuery(conn, `DELETE FROM ${OTHER_DB}.v_other WHERE id = 1`);
    await runQuery(conn, `INSERT INTO ${OTHER_DB}.v_other VALUES (1, 2)`);
    const table = await tableDef('v_other', OTHER_DB);
    assert.isAbove((await dataRows(table)).length, 1);

    await createTable('v_trigger', 'id INT PRIMARY KEY, v INT');
    await optimize('v_trigger');
    assert.lengthOf(withValue(await dataRows(table), 'id', 1), 1);
    assert.deepEqual(
      await runQuery(conn, `SELECT v FROM ${OTHER_DB}.v_other WHERE id = 1`),
      [{ v: 2 }]
    );
  });
});
