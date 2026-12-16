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

interface Row {
  u: number;
  k: number;
}

interface Physical {
  table: string;
  fields: string[];
  items: ItemRecord[];
}

const DB = 'mvcc_vacuum_suite';
const OTHER_DB = 'mvcc_vacuum_other';
const DOMAIN = '__dynamosql_default';
const STALE_AGE_SECONDS = 3600;
const RETRY_PATTERN = /retry|conflict|schema/i;
const SCALE_KEYS = 12;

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

function modelIds(
  model: Map<number, Row>,
  pick: (row: Row) => boolean
): number[] {
  return [...model]
    .filter(([, row]) => pick(row))
    .map(([id]) => id)
    .sort((a, b) => a - b);
}

function keyOf(item: ItemRecord, fields: string[]): string {
  return JSON.stringify(fields.map((name) => item[name] ?? null));
}

function identityFields(table: CatalogTable): Omit<Physical, 'items'>[] {
  const parts: Omit<Physical, 'items'>[] = [
    { table: table.dynamodb_table, fields: ['id'] },
  ];
  for (const index of table.indexes) {
    if ('dynamodb_table' in index) {
      parts.push({
        table: index.dynamodb_table,
        fields: index.unique ? index.columns : [...index.columns, 'id'],
      });
    }
  }
  return parts;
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
    await runQuery(conn, `DROP DATABASE IF EXISTS ${DB}`);
    await runQuery(conn, `DROP DATABASE IF EXISTS ${OTHER_DB}`);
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

  async function scanTable(physicalName: string): Promise<ItemRecord[]> {
    return dynamo.queryQL({
      sql: `SELECT * FROM "_${physicalName}"`,
      consistent: true,
    });
  }

  async function physicalState(table: CatalogTable): Promise<Physical[]> {
    return Promise.all(
      identityFields(table).map(async (part) => ({
        ...part,
        items: await scanTable(part.table),
      }))
    );
  }

  async function existingPhysical(table: CatalogTable): Promise<string[]> {
    const names = identityFields(table).map((part) => part.table);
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

  async function expectIds(sql: string, expected: number[]): Promise<void> {
    assert.deepEqual(ids(await runQuery(conn, sql)), expected);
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
    const cutoff = Math.floor(Date.now() / 1000) - STALE_AGE_SECONDS;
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

  async function waitUntilAbsent(names: string[]): Promise<void> {
    const deadline = Date.now() + 60000;
    while ((await tablesExist(names)).length > 0) {
      if (Date.now() > deadline) {
        assert.deepEqual(await tablesExist(names), []);
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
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
    const intent = JSON.stringify({
      kind: 'create_table',
      table_uuid: randomUUID(),
      dynamodb_table: physical,
    });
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

  async function padUntilHighestPasses(
    tx: number,
    table: string
  ): Promise<void> {
    for (let pad = 100000; (await highestTxId()) <= tx; pad++) {
      await runQuery(conn, `INSERT INTO ${DB}.${table} VALUES (${pad}, 0)`);
    }
  }

  function versionsFrom(state: Physical[], tx: number): number {
    let count = 0;
    for (const part of state) {
      for (const item of part.items) {
        if (num(item, 'TX_ID') === tx) {
          count++;
        }
      }
    }
    return count;
  }

  async function assertRetention(
    before: Physical[],
    table: CatalogTable,
    fenced: number[] = []
  ): Promise<void> {
    const floor = await floorTxId();
    const after = await physicalState(table);
    for (const part of after) {
      const prior = before.find((p) => p.table === part.table);
      if (prior === undefined) {
        throw new Error(`no prior state for ${part.table}`);
      }
      const expected: string[] = [];
      const newestBelow = new Map<string, { tx: number; deleted: boolean }>();
      for (const item of prior.items) {
        const tx = num(item, 'TX_ID');
        const key = keyOf(item, part.fields);
        if (fenced.includes(tx)) {
          continue;
        }
        if (tx >= floor) {
          expected.push(`${key}|${tx}`);
          continue;
        }
        const current = newestBelow.get(key);
        if (current === undefined || tx > current.tx) {
          newestBelow.set(key, { tx, deleted: item.DELETED?.BOOL === true });
        }
      }
      const actual = part.items.map(
        (item) => `${keyOf(item, part.fields)}|${num(item, 'TX_ID')}`
      );
      const optional = new Set<string>();
      for (const [key, { tx, deleted }] of newestBelow) {
        if (deleted) {
          optional.add(`${key}|${tx}`);
        } else {
          expected.push(`${key}|${tx}`);
        }
      }
      for (const entry of actual) {
        if (!expected.includes(entry) && !optional.has(entry)) {
          assert.fail(`${part.table} keeps unexpected version ${entry}`);
        }
      }
      for (const entry of expected) {
        assert.include(actual, entry, `${part.table} lost ${entry}`);
      }
    }
  }

  async function assertModel(
    name: string,
    model: Map<number, Row>
  ): Promise<void> {
    await expectIds(
      `SELECT id FROM ${DB}.${name}`,
      modelIds(model, () => true)
    );
    for (let k = 0; k < 3; k++) {
      await expectIds(
        `SELECT id FROM ${DB}.${name} WHERE k = ${k}`,
        modelIds(model, (row) => row.k === k)
      );
    }
    for (let id = 1; id <= SCALE_KEYS; id++) {
      await expectIds(
        `SELECT id FROM ${DB}.${name} WHERE id = ${id}`,
        modelIds(model, (row) => model.get(id) === row)
      );
      for (const u of [100 + id, 500 + id]) {
        await expectIds(
          `SELECT id FROM ${DB}.${name} WHERE u = ${u}`,
          modelIds(model, (row) => row.u === u)
        );
      }
    }
  }

  it('one OPTIMIZE over a scaled history keeps only the latest version per identity and the SQL results match a model', async function () {
    const name = 'vac_scale';
    await createTable(
      name,
      'id INT PRIMARY KEY, u INT, k INT, UNIQUE KEY uk (u), KEY ik (k)'
    );
    const model = new Map<number, Row>();
    async function write(id: number, row: Row): Promise<void> {
      await runQuery(
        conn,
        `INSERT INTO ${DB}.${name} VALUES (${id}, ${row.u}, ${row.k})`
      );
      model.set(id, row);
    }
    async function remove(id: number): Promise<void> {
      await runQuery(conn, `DELETE FROM ${DB}.${name} WHERE id = ${id}`);
      model.delete(id);
    }
    for (let id = 1; id <= SCALE_KEYS; id++) {
      await write(id, { u: 100 + id, k: id % 3 });
    }
    for (let cycle = 1; cycle <= 3; cycle++) {
      for (let id = 1; id <= SCALE_KEYS; id++) {
        await remove(id);
        const moved = cycle === 3 && id % 2 === 0;
        await write(id, {
          u: moved ? 500 + id : 100 + id,
          k: (id + cycle) % 3,
        });
      }
    }
    for (let id = 1; id <= 4; id++) {
      await remove(id);
    }

    const table = await tableDef(name);
    const before = await physicalState(table);
    await optimize(name);
    await assertRetention(before, table);
    await assertModel(name, model);
  });

  it('more writes after a scaled OPTIMIZE and a second OPTIMIZE leave no stale versions and the results match the model', async function () {
    const name = 'vac_scale_again';
    await createTable(
      name,
      'id INT PRIMARY KEY, u INT, k INT, UNIQUE KEY uk (u), KEY ik (k)'
    );
    const model = new Map<number, Row>();
    async function write(id: number, row: Row): Promise<void> {
      await runQuery(
        conn,
        `INSERT INTO ${DB}.${name} VALUES (${id}, ${row.u}, ${row.k})`
      );
      model.set(id, row);
    }
    async function remove(id: number): Promise<void> {
      await runQuery(conn, `DELETE FROM ${DB}.${name} WHERE id = ${id}`);
      model.delete(id);
    }
    for (let id = 1; id <= SCALE_KEYS; id++) {
      await write(id, { u: 100 + id, k: id % 3 });
    }
    for (let cycle = 1; cycle <= 3; cycle++) {
      for (let id = 1; id <= SCALE_KEYS; id++) {
        await remove(id);
        const moved = cycle === 3 && id % 2 === 0;
        await write(id, {
          u: moved ? 500 + id : 100 + id,
          k: (id + cycle) % 3,
        });
      }
    }
    for (let id = 1; id <= 4; id++) {
      await remove(id);
    }
    await optimize(name);

    for (let cycle = 4; cycle <= 5; cycle++) {
      for (let id = 5; id <= 8; id++) {
        await remove(id);
        await write(id, { u: 100 + id, k: (id + cycle) % 3 });
      }
    }
    await remove(9);
    await write(1, { u: 101, k: 2 });

    const table = await tableDef(name);
    const before = await physicalState(table);
    await optimize(name);
    await assertRetention(before, table);
    await assertModel(name, model);
  });

  it('an OPTIMIZE that finds a reader lease keeps the version visible at its head until the lease is deleted', async function () {
    await createTable('vac_lease', 'id INT PRIMARY KEY, v INT');
    await runQuery(conn, `INSERT INTO ${DB}.vac_lease VALUES (1, 1)`);
    const leased = await headTxId();
    await runQuery(conn, `DELETE FROM ${DB}.vac_lease WHERE id = 1`);
    await runQuery(conn, `INSERT INTO ${DB}.vac_lease VALUES (1, 2)`);
    await runQuery(conn, `DELETE FROM ${DB}.vac_lease WHERE id = 1`);
    await runQuery(conn, `INSERT INTO ${DB}.vac_lease VALUES (1, 3)`);
    const table = await tableDef('vac_lease');
    const view = await viewOf('vac_lease', ['id = 1']);

    const leaseKey = randomUUID();
    await putLease(leaseKey, leased, Math.floor(Date.now() / 1000) + 600);
    try {
      await optimize('vac_lease');
      assert.deepEqual(await viewOf('vac_lease', ['id = 1']), view);
      const protectedState = await physicalState(table);
      assert.isAbove(versionsFrom(protectedState, leased), 0);

      await deleteLease(leaseKey);
      await optimize('vac_lease');
      assert.deepEqual(await viewOf('vac_lease', ['id = 1']), view);
      const after = await physicalState(table);
      await assertRetention(protectedState, table);
      assert.equal(versionsFrom(after, leased), 0);
    } finally {
      await deleteLease(leaseKey);
    }
  });

  it('an expired reader lease is deleted by OPTIMIZE', async function () {
    await createTable('vac_expired', 'id INT PRIMARY KEY, v INT');
    await runQuery(conn, `INSERT INTO ${DB}.vac_expired VALUES (1, 1)`);
    const leaseKey = randomUUID();
    await putLease(
      leaseKey,
      await headTxId(),
      Math.floor(Date.now() / 1000) - 100
    );

    await optimize('vac_expired');
    assert.isFalse(await leaseExists(leaseKey));
  });

  it('a stale staged transaction is fenced, and its rows and index entries are removed without changing results', async function () {
    await createTable('vac_stale', 'id INT PRIMARY KEY, v INT, KEY kv (v)');
    await runQuery(conn, `INSERT INTO ${DB}.vac_stale VALUES (1, 1)`);
    const table = await tableDef('vac_stale');
    const staged = await stageInsert(
      'vac_stale',
      { id: 100, v: 9 },
      Math.floor(Date.now() / 1000) - STALE_AGE_SECONDS
    );
    await padUntilHighestPasses(staged, 'vac_stale');
    assert.isAbove(versionsFrom(await physicalState(table), staged), 0);
    const view = await viewOf('vac_stale', ['id = 1', 'id = 100']);

    await optimize('vac_stale');
    assert.isTrue((await txRecord(staged)).invalidated?.BOOL === true);
    assert.deepEqual(await viewOf('vac_stale', ['id = 1', 'id = 100']), view);
    assert.equal(versionsFrom(await physicalState(table), staged), 0);
  });

  it('a fresh staged transaction is neither fenced nor cleaned until its heartbeat ages', async function () {
    await createTable('vac_fresh', 'id INT PRIMARY KEY, v INT, KEY kv (v)');
    await runQuery(conn, `INSERT INTO ${DB}.vac_fresh VALUES (1, 1)`);
    const table = await tableDef('vac_fresh');
    const fresh = await stageInsert(
      'vac_fresh',
      { id: 300, v: 9 },
      Math.floor(Date.now() / 1000)
    );
    await padUntilHighestPasses(fresh, 'vac_fresh');
    const present = versionsFrom(await physicalState(table), fresh);
    assert.isAbove(present, 0);
    const view = await viewOf('vac_fresh', ['id = 300']);

    await optimize('vac_fresh');
    assert.isUndefined((await txRecord(fresh)).invalidated?.BOOL);
    assert.equal(versionsFrom(await physicalState(table), fresh), present);
    assert.deepEqual(await viewOf('vac_fresh', ['id = 300']), view);

    await setLastAlive(
      fresh,
      Math.floor(Date.now() / 1000) - STALE_AGE_SECONDS
    );
    await optimize('vac_fresh');
    assert.isTrue((await txRecord(fresh)).invalidated?.BOOL === true);
    assert.equal(versionsFrom(await physicalState(table), fresh), 0);
    assert.deepEqual(await viewOf('vac_fresh', ['id = 300']), view);
  });

  it('a fenced staged DDL transaction with a create_table intent has its provisioned table removed by OPTIMIZE', async function () {
    await createTable('vac_ddl_pad', 'id INT PRIMARY KEY, v INT');
    const staged = await stageCreateTable(
      'vac_orphan_ddl',
      Math.floor(Date.now() / 1000) - STALE_AGE_SECONDS
    );
    assert.lengthOf(await tablesExist([staged.physical]), 1);
    await padUntilHighestPasses(staged.tx, 'vac_ddl_pad');

    await optimize('vac_ddl_pad');
    assert.isTrue((await txRecord(staged.tx)).invalidated?.BOOL === true);
    assert.deepEqual(await tablesExist([staged.physical]), []);
  });

  it('a live table, a fenced staged transaction, and a dropped table under a reader lease are handled by one OPTIMIZE', async function () {
    await createTable(
      'vac_combo_drop',
      'id INT PRIMARY KEY, v INT, KEY kv (v)'
    );
    await runQuery(conn, `INSERT INTO ${DB}.vac_combo_drop VALUES (1, 1)`);
    const dropped = await existingPhysical(await tableDef('vac_combo_drop'));

    await createTable(
      'vac_combo_live',
      'id INT PRIMARY KEY, v INT, KEY kv (v)'
    );
    await runQuery(conn, `INSERT INTO ${DB}.vac_combo_live VALUES (1, 1)`);
    await runQuery(conn, `DELETE FROM ${DB}.vac_combo_live WHERE id = 1`);
    await runQuery(conn, `INSERT INTO ${DB}.vac_combo_live VALUES (1, 2)`);
    const fenced = await stageInsert(
      'vac_combo_live',
      { id: 100, v: 7 },
      Math.floor(Date.now() / 1000) - STALE_AGE_SECONDS
    );
    await padUntilHighestPasses(fenced, 'vac_combo_live');

    const leaseKey = randomUUID();
    await putLease(
      leaseKey,
      await headTxId(),
      Math.floor(Date.now() / 1000) + 600
    );
    try {
      await runQuery(conn, `DROP TABLE ${DB}.vac_combo_drop`);
      const live = await tableDef('vac_combo_live');
      const liveBefore = await physicalState(live);
      const view = await viewOf('vac_combo_live', ['id = 1', 'id = 100']);

      await optimize('vac_combo_live');
      assert.isTrue((await txRecord(fenced)).invalidated?.BOOL === true);
      assert.deepEqual(
        await viewOf('vac_combo_live', ['id = 1', 'id = 100']),
        view
      );
      const liveAfter = await physicalState(live);
      await assertRetention(liveBefore, live, [fenced]);
      assert.equal(versionsFrom(liveAfter, fenced), 0);
      assert.deepEqual(await tablesExist(dropped), dropped);

      await deleteLease(leaseKey);
      await optimize('vac_combo_live');
      await waitUntilAbsent(dropped);
    } finally {
      await deleteLease(leaseKey);
    }
  });

  it('a table dropped with no reader lease has its physical tables removed by OPTIMIZE', async function () {
    await createTable('vac_drop', 'id INT PRIMARY KEY, v INT, KEY kv (v)');
    await runQuery(conn, `INSERT INTO ${DB}.vac_drop VALUES (1, 1)`);
    const physical = await existingPhysical(await tableDef('vac_drop'));
    await runQuery(conn, `DROP TABLE ${DB}.vac_drop`);
    await createTable('vac_drop_next', 'id INT PRIMARY KEY');

    await optimize('vac_drop_next');
    assert.deepEqual(await tablesExist(physical), []);
  });

  it('concurrent OPTIMIZE calls with inserts, deletes, and reads leave the visible rows equal to the committed model', async function () {
    await createTable('vac_conc', 'id INT PRIMARY KEY, n INT, KEY kn (n)');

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
          `INSERT INTO ${DB}.vac_conc VALUES (${id}, ${id * 10})`
        );
      }
    });
    const highWriter = withConnection(async (c) => {
      for (let id = 21; id <= 40; id++) {
        await runRetrying(
          c,
          `INSERT INTO ${DB}.vac_conc VALUES (${id}, ${id * 10})`
        );
      }
      for (let id = 22; id <= 40; id += 2) {
        await runRetrying(c, `DELETE FROM ${DB}.vac_conc WHERE id = ${id}`);
      }
    });
    const reader = withConnection(async (c) => {
      for (let i = 0; i < 10; i++) {
        await runRetrying(c, `SELECT id FROM ${DB}.vac_conc WHERE n = 50`);
        await runRetrying(c, `SELECT id FROM ${DB}.vac_conc`);
      }
    });
    async function optimizer(): Promise<void> {
      await withConnection(async (c) => {
        for (let i = 0; i < 3; i++) {
          await runRetrying(c, `OPTIMIZE TABLE ${DB}.vac_conc`);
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
      ids(await runQuery(conn, `SELECT id FROM ${DB}.vac_conc`)),
      model
    );

    const table = await tableDef('vac_conc');
    const before = await physicalState(table);
    await optimize('vac_conc');
    await assertRetention(before, table);
    assert.deepEqual(
      ids(await runQuery(conn, `SELECT id FROM ${DB}.vac_conc`)),
      model
    );
  });

  it('DECIMAL rows inserted and deleted between two OPTIMIZE runs stay deleted, whatever spelling wrote them', async function () {
    const name = 'vac_dec';
    await createTable(
      name,
      'id DECIMAL(10,2) PRIMARY KEY, d DECIMAL(10,2), v INT, KEY kd (d), KEY hd (d) USING HASH'
    );
    await optimize(name);
    const keys = ['9002.50', '9004.00', '9005.0', '9006', '9001.25', '9003.75'];
    for (const [i, key] of keys.entries()) {
      await runQuery(
        conn,
        `INSERT INTO ${DB}.${name} VALUES (${key}, '${key}', ${i})`
      );
    }
    await runQuery(conn, `DELETE FROM ${DB}.${name} WHERE id = '9002.50'`);
    await runQuery(conn, `DELETE FROM ${DB}.${name} WHERE id = 9004.00`);
    await runQuery(conn, `DELETE FROM ${DB}.${name} WHERE id = 9005.0`);
    await runQuery(conn, `DELETE FROM ${DB}.${name} WHERE 9001.25 = id`);
    await optimize(name);
    await optimize(name);
    const rows = await runQuery(
      conn,
      `SELECT id, v FROM ${DB}.${name} ORDER BY id`
    );
    assert.deepEqual(
      rows.map((row) => [Number(row.id), Number(row.v)]),
      [
        [9003.75, 5],
        [9006, 3],
      ]
    );
    for (const key of keys) {
      const live = key === '9006' || key === '9003.75';
      for (const where of [`id = ${key}`, `d = ${key}`]) {
        const found = await runQuery(
          conn,
          `SELECT id FROM ${DB}.${name} WHERE ${where}`
        );
        assert.lengthOf(found, live ? 1 : 0, where);
      }
    }
  });

  it('OPTIMIZE of several tables returns one OK row per table in statement order', async function () {
    await createTable('vac_multi_a', 'id INT PRIMARY KEY, v INT');
    await createTable('vac_multi_b', 'id INT PRIMARY KEY, v INT');
    await runQuery(conn, `INSERT INTO ${DB}.vac_multi_a VALUES (1, 1)`);

    assert.deepEqual(
      await runQuery(
        conn,
        `OPTIMIZE TABLE ${DB}.vac_multi_a, ${DB}.vac_multi_b`
      ),
      [
        {
          Table: `${DB}.vac_multi_a`,
          Op: 'optimize',
          Msg_type: 'status',
          Msg_text: 'OK',
        },
        {
          Table: `${DB}.vac_multi_b`,
          Op: 'optimize',
          Msg_type: 'status',
          Msg_text: 'OK',
        },
      ]
    );
  });

  it('OPTIMIZE on a table that does not exist returns an error row followed by a failure status row', async function () {
    const rows = await optimize('vac_missing');
    assert.deepEqual(
      rows.map((row) => [row.Table, row.Op, row.Msg_type]),
      [
        [`${DB}.vac_missing`, 'optimize', 'Error'],
        [`${DB}.vac_missing`, 'optimize', 'status'],
      ]
    );
  });

  it('OPTIMIZE of a table in one database leaves the results of a table in another database unchanged', async function () {
    await createTable('vac_other', 'id INT PRIMARY KEY, v INT', OTHER_DB);
    await runQuery(conn, `INSERT INTO ${OTHER_DB}.vac_other VALUES (1, 1)`);
    await runQuery(conn, `DELETE FROM ${OTHER_DB}.vac_other WHERE id = 1`);
    await runQuery(conn, `INSERT INTO ${OTHER_DB}.vac_other VALUES (1, 2)`);

    await createTable('vac_trigger', 'id INT PRIMARY KEY, v INT');
    await optimize('vac_trigger');
    assert.deepEqual(
      await runQuery(conn, `SELECT v FROM ${OTHER_DB}.vac_other WHERE id = 1`),
      [{ v: 2 }]
    );
  });
});
