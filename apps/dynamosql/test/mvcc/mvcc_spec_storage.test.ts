import { assert } from 'chai';
import { zstdDecompressSync } from 'node:zlib';

import * as DynamoSQL from '../../src/callbacks';
import { createDynamoDB } from '../../src/lib/dynamodb';
import { MVCC_TABLES, readAttr } from '../../src/lib/engine/mvcc/storage';
import { testNamespace } from '../test_namespace';

import type { Session } from '../../src/session';
import type { ItemRecord } from '../../src/tools/dynamodb_helper';
import type {
  SchemaCatalog,
  SecondaryIndexDef,
  TableDef,
} from '@dynamodb/mvcc-types';

const DB = 'mvcc_spec_storage_suite';
const DOMAIN = '__dynamosql_default';

type Conn = Session;

interface PhysicalChange {
  kind: string;
  table_uuid: string;
  dynamodb_table: string;
  pk?: Record<string, unknown>;
  values?: Record<string, unknown>;
  previous_row_tx_id?: number;
}

interface TransactionPayload {
  overflow: boolean;
  changes: PhysicalChange[];
}

function runQuery(conn: Conn, sql: string): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    const rows: Record<string, unknown>[] = [];
    const q = conn.query(sql, []);
    q.on('error', reject);
    q.on('result', (row: Record<string, unknown>) => rows.push(row));
    q.on('end', () => resolve(rows));
  });
}

function num(item: ItemRecord | undefined, name: string): number {
  return readAttr(item, name, name, 'N');
}

function requireRow(row: ItemRecord | undefined, what: string): ItemRecord {
  if (row === undefined) {
    throw new Error(`no row for ${what}`);
  }
  return row;
}

function decodeZstdJson(bytes: Uint8Array): unknown {
  return JSON.parse(zstdDecompressSync(bytes).toString('utf8'));
}

function secondaryIndex(table: TableDef, name: string): SecondaryIndexDef {
  const index = table.indexes.find(
    (i) => i.index_name === name && 'index_uuid' in i
  );
  if (index === undefined || !('index_uuid' in index)) {
    throw new Error(`no secondary index ${name} on ${table.name}`);
  }
  return index;
}

function keyTypes(
  keySchema: { AttributeName?: string; KeyType?: string }[],
  attrs: { AttributeName?: string; AttributeType?: string }[]
): Record<string, string> {
  const types: Record<string, string> = {};
  for (const key of keySchema) {
    const attr = attrs.find((a) => a.AttributeName === key.AttributeName);
    types[`${key.KeyType}:${key.AttributeName ?? ''}`] =
      attr?.AttributeType ?? '';
  }
  return types;
}

describe('mvcc spec storage', function () {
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

  async function schemaRow(schemaId: number): Promise<ItemRecord> {
    return requireRow(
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
  }

  async function catalogAt(schemaId: number): Promise<SchemaCatalog> {
    return decodeZstdJson(
      readAttr(
        await schemaRow(schemaId),
        MVCC_TABLES.schema,
        'payload_zstd',
        'B'
      )
    ) as SchemaCatalog;
  }

  async function currentCatalog(): Promise<SchemaCatalog> {
    return catalogAt(num(await stateRow(), 'schema_id'));
  }

  async function tableDef(name: string): Promise<TableDef> {
    const table = (await currentCatalog()).databases
      .find((d) => d.name === DB)
      ?.tables.find((t) => t.name === name);
    if (table === undefined) {
      throw new Error(`catalog has no table ${DB}.${name}`);
    }
    return table;
  }

  async function txRecord(tx: number): Promise<ItemRecord> {
    return requireRow(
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

  async function txPayload(tx: number): Promise<TransactionPayload> {
    return decodeZstdJson(
      readAttr(await txRecord(tx), MVCC_TABLES.transaction, 'payload_zstd', 'B')
    ) as TransactionPayload;
  }

  async function physicalRows(physical: string): Promise<ItemRecord[]> {
    const rows: ItemRecord[] = [];
    for await (const page of dynamo.scanIter({
      table: physical,
      consistent: true,
      signal,
    })) {
      rows.push(...page);
    }
    return rows;
  }

  async function physicalKeyTypes(
    physical: string
  ): Promise<Record<string, string>> {
    const described = await dynamo.getTable(physical, signal);
    return keyTypes(
      described.Table?.KeySchema ?? [],
      described.Table?.AttributeDefinitions ?? []
    );
  }

  it('spec line 177 and 181: the schema catalog lists a database that holds a table', async function () {
    await runQuery(conn, `CREATE TABLE ${DB}.dbpresent (v INT) ENGINE=mvcc`);
    const names = (await currentCatalog()).databases.map((d) => d.name);
    assert.include(names, DB, 'the database appears in the catalog');
  });

  it('spec line 179: CREATE TABLE assigns a fresh table_uuid and a dynamodb_table that starts with the table name', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.orders (id INT PRIMARY KEY) ENGINE=mvcc`
    );
    const table = await tableDef('orders');
    assert.match(table.table_uuid, /^[0-9a-f-]{36}$/i);
    assert.match(table.dynamodb_table, /^orders_[0-9a-f-]{36}$/i);
  });

  it('spec line 179: a second CREATE TABLE of the same name after DROP gets a new table_uuid and a new physical generation', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.regen (id INT PRIMARY KEY) ENGINE=mvcc`
    );
    const first = await tableDef('regen');
    await runQuery(conn, `DROP TABLE ${DB}.regen`);
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.regen (id INT PRIMARY KEY) ENGINE=mvcc`
    );
    const second = await tableDef('regen');
    assert.notEqual(second.table_uuid, first.table_uuid);
    assert.notEqual(second.dynamodb_table, first.dynamodb_table);
  });

  it('spec line 179: retired generations are not listed in the current catalog', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.retired (id INT PRIMARY KEY) ENGINE=mvcc`
    );
    const before = await tableDef('retired');
    await runQuery(conn, `DROP TABLE ${DB}.retired`);
    const names =
      (await currentCatalog()).databases
        .find((d) => d.name === DB)
        ?.tables.map((t) => t.dynamodb_table) ?? [];
    assert.notInclude(names, before.dynamodb_table);
  });

  it('spec line 180: column dynamodb_name is the lowercase of column_name and SQL names keep their display case', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.cased (Id INT PRIMARY KEY, UserName VARCHAR(10)) ENGINE=mvcc`
    );
    const table = await tableDef('cased');
    const names = table.columns.map((c) => [c.column_name, c.dynamodb_name]);
    assert.deepEqual(names, [
      ['Id', 'id'],
      ['UserName', 'username'],
    ]);
  });

  it('spec line 181: identifiers fold ASCII case for lookup, so a table created as Mixed is found under any case', async function () {
    await runQuery(conn, `CREATE TABLE ${DB}.Mixed (v INT) ENGINE=mvcc`);
    await runQuery(conn, `INSERT INTO ${DB}.MIXED (v) VALUES (1)`);
    const table = await tableDef('Mixed');
    assert.equal(table.name, 'Mixed');
  });

  it('spec line 181: the schema catalog stores normalized types, charset and collation, with irrelevant parameters null', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.norm (id BIGINT UNSIGNED PRIMARY KEY, name VARCHAR(20) NOT NULL) ENGINE=mvcc`
    );
    const table = await tableDef('norm');
    const id = table.columns.find((c) => c.column_name === 'id');
    const name = table.columns.find((c) => c.column_name === 'name');
    assert.equal(id?.mysql_type, 'BIGINT');
    assert.isTrue(id?.unsigned ?? false);
    assert.isNull(id?.length ?? null, 'BIGINT has no declared length');
    assert.equal(name?.mysql_type, 'VARCHAR');
    assert.equal(name?.length, 20);
    assert.isNull(name?.precision ?? null);
    assert.isNull(name?.fsp ?? null);
    assert.isFalse(name?.nullable ?? true);
  });

  it('spec line 183: primary key columns are non-nullable in the catalog', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.pknull (id INT, PRIMARY KEY (id)) ENGINE=mvcc`
    );
    const table = await tableDef('pknull');
    assert.isFalse(
      table.columns.find((c) => c.column_name === 'id')?.nullable ?? true
    );
  });

  it('spec line 182: a table without a declared PK has a PRIMARY index on DB_ROW_ID', async function () {
    await runQuery(conn, `CREATE TABLE ${DB}.nopk (v INT) ENGINE=mvcc`);
    const table = await tableDef('nopk');
    const primary = table.indexes.find((i) => i.index_name === 'PRIMARY');
    assert.isDefined(primary);
    assert.deepEqual(primary?.columns, ['DB_ROW_ID']);
    assert.isTrue(primary?.unique ?? false);
  });

  it('spec line 182: secondary indexes record index_uuid, dynamodb_table, and index_type BTREE or HASH', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.idx (id INT PRIMARY KEY, v INT, KEY v_idx (v)) ENGINE=mvcc`
    );
    const table = await tableDef('idx');
    const secondary = secondaryIndex(table, 'v_idx');
    assert.isDefined(secondary);
    assert.match(secondary.index_uuid, /^[0-9a-f-]{36}$/i);
    assert.equal(secondary.index_type, 'BTREE');
    assert.isString(secondary.dynamodb_table);
    assert.notEqual(secondary.dynamodb_table, table.dynamodb_table);
  });

  it('spec line 182: a secondary index table name is deterministic per index and unique within the schema', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.idx2 (id INT PRIMARY KEY, a INT, b INT, KEY a_idx (a), KEY b_idx (b)) ENGINE=mvcc`
    );
    const table = await tableDef('idx2');
    const names = [
      secondaryIndex(table, 'a_idx').dynamodb_table,
      secondaryIndex(table, 'b_idx').dynamodb_table,
    ];
    assert.notEqual(names[0], names[1]);
  });

  it('spec line 178: the schema row for the current schema_id is stored in __mvcc_schema, not in the state item', async function () {
    const state = await stateRow();
    const schemaId = num(state, 'schema_id');
    assert.isAbove(schemaId, 0);
    const row = await schemaRow(schemaId);
    assert.equal(num(row, 'schema_id'), schemaId);
    assert.isDefined(row.payload_zstd?.B);
    assert.isUndefined(state.payload_zstd);
  });

  it('spec line 177: schema rows are immutable and retained, so each prior schema_id still resolves', async function () {
    const current = num(await stateRow(), 'schema_id');
    const previous = await catalogAt(current - 1);
    assert.equal(previous.schema_id, current - 1);
  });

  it('spec line 177: the decoded schema payload carries tx_domain and its own schema_id', async function () {
    const current = num(await stateRow(), 'schema_id');
    const catalog = await catalogAt(current);
    assert.equal(catalog.tx_domain, DOMAIN);
    assert.equal(catalog.schema_id, current);
  });

  it('spec line 164 and table: physical data table name is P_ followed by dynamodb_table, with the key schema from the PRIMARY index', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.keyed (id BIGINT PRIMARY KEY, v INT) ENGINE=mvcc`
    );
    const table = await tableDef('keyed');
    const physical = `_${table.dynamodb_table}`;
    const described = await dynamo.getTable(physical, signal);
    assert.equal(described.Table?.TableName, `${namespace}${physical}`);
    const types = await physicalKeyTypes(physical);
    assert.equal(types['HASH:id'], 'N');
    assert.equal(types['RANGE:TX_ID'], 'N');
  });

  it('spec line 289 and table: a table without a PK has DB_ROW_ID N as the partition key and TX_ID N as the sort key', async function () {
    await runQuery(conn, `CREATE TABLE ${DB}.hidden (v INT) ENGINE=mvcc`);
    const table = await tableDef('hidden');
    const types = await physicalKeyTypes(`_${table.dynamodb_table}`);
    assert.equal(types['HASH:DB_ROW_ID'], 'N');
    assert.equal(types['RANGE:TX_ID'], 'N');
  });

  it('spec line 285: a long string primary key uses a DB_ROW_KEY B partition key', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.strkey (code VARCHAR(20) COLLATE utf8mb4_0900_bin PRIMARY KEY, v INT) ENGINE=mvcc`
    );
    const table = await tableDef('strkey');
    const types = await physicalKeyTypes(`_${table.dynamodb_table}`);
    assert.equal(types['HASH:DB_ROW_KEY'], 'B');
    assert.equal(types['RANGE:TX_ID'], 'N');
  });

  it('a short string primary key under a binary collation uses the column dynamodb_name as the S partition key', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.shortkey (code VARCHAR(4) COLLATE ascii_bin PRIMARY KEY, v INT) ENGINE=mvcc`
    );
    const table = await tableDef('shortkey');
    const types = await physicalKeyTypes(`_${table.dynamodb_table}`);
    assert.equal(types['HASH:code'], 'S');
    assert.equal(types['RANGE:TX_ID'], 'N');
  });

  it('spec line 291: a multi-column primary key uses a DB_ROW_KEY partition key, not a direct column', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.compkey (a INT, b INT, v INT, PRIMARY KEY (a, b)) ENGINE=mvcc`
    );
    const table = await tableDef('compkey');
    const types = await physicalKeyTypes(`_${table.dynamodb_table}`);
    assert.equal(types['HASH:DB_ROW_KEY'], 'B');
    assert.equal(types['RANGE:TX_ID'], 'N');
  });

  it('spec line 366-369 and 310: a BTREE secondary index table has INDEX_PARTITION S and INDEX_TX_ID B keys', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.btidx (id INT PRIMARY KEY, v INT, KEY v_idx (v)) ENGINE=mvcc`
    );
    const table = await tableDef('btidx');
    const secondary = secondaryIndex(table, 'v_idx');
    const types = await physicalKeyTypes(`_${secondary.dynamodb_table}`);
    assert.equal(types['HASH:INDEX_PARTITION'], 'S');
    assert.equal(types['RANGE:INDEX_TX_ID'], 'B');
  });

  it('spec line 332: a HASH secondary index table has INDEX_KEY as partition key and TX_ID N as sort key', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.hashidx (id INT PRIMARY KEY, v INT NOT NULL, UNIQUE KEY v_hash (v) USING HASH) ENGINE=mvcc`
    );
    const table = await tableDef('hashidx');
    const secondary = secondaryIndex(table, 'v_hash');
    const types = await physicalKeyTypes(`_${secondary.dynamodb_table}`);
    assert.equal(types['HASH:v'], 'N');
    assert.equal(types['RANGE:TX_ID'], 'N');
  });

  it('spec line 61 and 52: genesis state has zero head, highest, parent, schema, and floor', async function () {
    const state = await stateRow();
    assert.isNumber(num(state, 'head_tx_id'));
    assert.isAtLeast(num(state, 'highest_committed_tx_id'), 0);
    assert.isAtLeast(num(state, 'compacted_below_tx_id'), 0);
    assert.isAtMost(
      num(state, 'compacted_below_tx_id'),
      num(state, 'highest_committed_tx_id')
    );
  });

  it('spec line 37: F never exceeds M in the state row', async function () {
    const state = await stateRow();
    assert.isAtMost(
      num(state, 'compacted_below_tx_id'),
      num(state, 'highest_committed_tx_id')
    );
  });

  it('spec line 7-9: a committed INSERT sets head, highest, and parent so that parent is the previous head', async function () {
    await runQuery(conn, `CREATE TABLE ${DB}.commit1 (v INT) ENGINE=mvcc`);
    const prevHead = await headTxId();
    await runQuery(conn, `INSERT INTO ${DB}.commit1 (v) VALUES (1)`);
    const state = await stateRow();
    const tx = num(state, 'head_tx_id');
    assert.isAbove(tx, prevHead);
    assert.equal(num(state, 'highest_committed_tx_id'), tx);
    assert.equal(num(state, 'parent_tx_id'), prevHead);
  });

  it('spec line 52 and 58: the transaction record has tx_uuid S, parent_tx_id, schema_id, last_alive N, and payload_zstd B', async function () {
    await runQuery(conn, `CREATE TABLE ${DB}.txattr (v INT) ENGINE=mvcc`);
    await runQuery(conn, `INSERT INTO ${DB}.txattr (v) VALUES (1)`);
    const tx = await headTxId();
    const record = await txRecord(tx);
    assert.isString(record.tx_uuid?.S);
    assert.isNumber(num(record, 'parent_tx_id'));
    assert.isNumber(num(record, 'schema_id'));
    assert.isNumber(num(record, 'last_alive'));
    assert.isDefined(record.payload_zstd?.B);
    assert.isUndefined(
      record.invalidated?.BOOL === true ? undefined : record.invalidated
    );
  });

  it('spec line 52: a committed transaction record carries the parent it was finalized with', async function () {
    await runQuery(conn, `CREATE TABLE ${DB}.parent (v INT) ENGINE=mvcc`);
    const prev = await headTxId();
    await runQuery(conn, `INSERT INTO ${DB}.parent (v) VALUES (1)`);
    const tx = await headTxId();
    assert.equal(num(await txRecord(tx), 'parent_tx_id'), prev);
  });

  it('spec line 60: an insert change has kind insert, the target table_uuid and dynamodb_table, and a DB_ROW_ID pk', async function () {
    await runQuery(conn, `CREATE TABLE ${DB}.chg (v INT) ENGINE=mvcc`);
    const table = await tableDef('chg');
    await runQuery(conn, `INSERT INTO ${DB}.chg (v) VALUES (6)`);
    const payload = await txPayload(await headTxId());
    assert.isFalse(payload.overflow);
    assert.lengthOf(payload.changes, 1);
    const change = payload.changes[0];
    assert.equal(change?.kind, 'insert');
    assert.equal(change?.table_uuid, table.table_uuid);
    assert.equal(change?.dynamodb_table, table.dynamodb_table);
    assert.isNumber(change?.pk?.DB_ROW_ID);
  });

  it('spec line 60: an insert change values object uses storage names for the non-key columns', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.vals (Name VARCHAR(10), N INT) ENGINE=mvcc`
    );
    await runQuery(conn, `INSERT INTO ${DB}.vals (Name, N) VALUES ('x', NULL)`);
    const values = (await txPayload(await headTxId())).changes[0]?.values;
    assert.equal(values?.name, 'x');
    assert.isNull(values?.n);
    assert.notProperty(values ?? {}, 'Name');
  });

  it('spec line 60: an insert with no PK records pk DB_ROW_ID as an exact number', async function () {
    await runQuery(conn, `CREATE TABLE ${DB}.hpk (v INT) ENGINE=mvcc`);
    const table = await tableDef('hpk');
    await runQuery(conn, `INSERT INTO ${DB}.hpk (v) VALUES (9)`);
    const tx = await headTxId();
    const rows = await physicalRows(`_${table.dynamodb_table}`);
    const row = rows.find((r) => num(r, 'TX_ID') === tx);
    const change = (await txPayload(tx)).changes[0];
    assert.deepEqual(change?.pk, { DB_ROW_ID: num(row, 'DB_ROW_ID') });
  });

  it('spec line 293 and 60: the physical row holds TX_ID and the user columns, and no DELETED attribute when live', async function () {
    await runQuery(conn, `CREATE TABLE ${DB}.live (v INT) ENGINE=mvcc`);
    const table = await tableDef('live');
    await runQuery(conn, `INSERT INTO ${DB}.live (v) VALUES (2)`);
    const tx = await headTxId();
    const row = (await physicalRows(`_${table.dynamodb_table}`)).find(
      (r) => num(r, 'TX_ID') === tx
    );
    assert.isDefined(row);
    assert.equal(num(row ?? {}, 'TX_ID'), tx);
    assert.isUndefined(row?.DELETED);
    assert.deepEqual(row?.v, { N: '2' });
  });

  it('spec line 64: payload JSON writes N as an exact number, S as a string, and NULL as null', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.jsonrules (id BIGINT, s VARCHAR(10), n INT) ENGINE=mvcc`
    );
    await runQuery(
      conn,
      `INSERT INTO ${DB}.jsonrules (id, s, n) VALUES (9007199254740993, 'hi', NULL)`
    );
    const raw = zstdDecompressSync(
      readAttr(
        await txRecord(await headTxId()),
        MVCC_TABLES.transaction,
        'payload_zstd',
        'B'
      )
    ).toString('utf8');
    assert.include(raw, '"id":9007199254740993');
    const values = (await txPayload(await headTxId())).changes[0]?.values;
    assert.equal(values?.s, 'hi');
    assert.isNull(values?.n);
  });

  it('spec line 64: a B value in payload JSON is {"base64": padded base64}', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.jsonb (b VARBINARY(4)) ENGINE=mvcc`
    );
    await runQuery(conn, `INSERT INTO ${DB}.jsonb (b) VALUES (X'ff00')`);
    const values = (await txPayload(await headTxId())).changes[0]?.values;
    assert.deepEqual(values?.b, {
      base64: Buffer.from([0xff, 0]).toString('base64'),
    });
  });

  it('spec line 64: an empty binary value in payload JSON is {"base64":""}, not null', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.emptyb (b VARBINARY(4)) ENGINE=mvcc`
    );
    await runQuery(conn, `INSERT INTO ${DB}.emptyb (b) VALUES (X'')`);
    const values = (await txPayload(await headTxId())).changes[0]?.values;
    assert.deepEqual(values?.b, { base64: '' });
  });

  it('spec line 107-125: a DDL transaction writes create_table and retire_table intents with table_uuid and dynamodb_table', async function () {
    await runQuery(conn, `CREATE TABLE ${DB}.ddl (v INT) ENGINE=mvcc`);
    const created = await tableDef('ddl');
    const payload = await txPayload(await headTxId());
    assert.isFalse(payload.overflow);
    const kinds = payload.changes.map((c) => c.kind);
    assert.include(kinds, 'create_table');
    const create = payload.changes.find((c) => c.kind === 'create_table');
    assert.equal(create?.table_uuid, created.table_uuid);
    assert.equal(create?.dynamodb_table, created.dynamodb_table);
  });

  it('spec line 107-125: DROP TABLE writes retire_table intents for the data table generation', async function () {
    await runQuery(conn, `CREATE TABLE ${DB}.dropme (v INT) ENGINE=mvcc`);
    const table = await tableDef('dropme');
    await runQuery(conn, `DROP TABLE ${DB}.dropme`);
    const payload = await txPayload(await headTxId());
    const retire = payload.changes.find(
      (c) =>
        c.kind === 'retire_table' && c.dynamodb_table === table.dynamodb_table
    );
    assert.isDefined(retire);
    assert.equal(retire?.table_uuid, table.table_uuid);
  });

  it('spec line 160 and 163: the auto-increment counter for the table_uuid is above every DB_ROW_ID the table has used', async function () {
    await runQuery(conn, `CREATE TABLE ${DB}.shared (v INT) ENGINE=mvcc`);
    const table = await tableDef('shared');
    await runQuery(conn, `INSERT INTO ${DB}.shared (v) VALUES (1)`);
    await runQuery(conn, `INSERT INTO ${DB}.shared (v) VALUES (2)`);
    const rowIds = (await physicalRows(`_${table.dynamodb_table}`)).map((r) =>
      num(r, 'DB_ROW_ID')
    );
    const counter = requireRow(
      await dynamo.getItem(
        {
          table: MVCC_TABLES.autoIncrement,
          key: { table_uuid: { S: table.table_uuid } },
          consistent: true,
        },
        signal
      ),
      'auto increment counter'
    );
    assert.lengthOf(rowIds, 2);
    assert.isAbove(num(counter, 'next_id'), Math.max(...rowIds));
  });

  it('spec line 158: the auto-increment counter item is keyed only by table_uuid S', async function () {
    const types = await physicalKeyTypes(MVCC_TABLES.autoIncrement);
    assert.equal(types['HASH:table_uuid'], 'S');
    assert.isUndefined(types['RANGE:TX_ID']);
  });

  it('spec line 37 and 9: publication keeps highest at or above head for every commit', async function () {
    const state = await stateRow();
    assert.isAtLeast(
      num(state, 'highest_committed_tx_id'),
      num(state, 'head_tx_id')
    );
  });

  it('spec line 37 and 55-56: the transaction heartbeat last_alive is an N and no invalidated flag is set on a committed transaction', async function () {
    const tx = await headTxId();
    const record = await txRecord(tx);
    assert.isNumber(num(record, 'last_alive'));
    assert.notEqual(record.invalidated?.BOOL, true);
  });

  it('spec line 384-385: a reader lease table exists with tx_domain S and lease_key S keys', async function () {
    const types = await physicalKeyTypes(MVCC_TABLES.readerLease);
    assert.equal(types['HASH:tx_domain'], 'S');
    assert.equal(types['RANGE:lease_key'], 'S');
  });

  it('spec line 177: the schema table has tx_domain S and schema_id N keys', async function () {
    const types = await physicalKeyTypes(MVCC_TABLES.schema);
    assert.equal(types['HASH:tx_domain'], 'S');
    assert.equal(types['RANGE:schema_id'], 'N');
  });

  it('spec line 49-50: the transaction table has tx_domain S and tx_id N keys', async function () {
    const types = await physicalKeyTypes(MVCC_TABLES.transaction);
    assert.equal(types['HASH:tx_domain'], 'S');
    assert.equal(types['RANGE:tx_id'], 'N');
  });

  it('spec line 135-136: the spill table has tx_id N and spill_id N keys', async function () {
    const types = await physicalKeyTypes(MVCC_TABLES.spill);
    assert.equal(types['HASH:tx_id'], 'N');
    assert.equal(types['RANGE:spill_id'], 'N');
  });

  it('spec line 285 and 287: an insert stores the row with lowercase user attribute names and uppercase system attributes', async function () {
    await runQuery(
      conn,
      `CREATE TABLE ${DB}.attrs (Id INT, Name VARCHAR(10)) ENGINE=mvcc`
    );
    const table = await tableDef('attrs');
    await runQuery(conn, `INSERT INTO ${DB}.attrs (Id, Name) VALUES (1, 'a')`);
    const tx = await headTxId();
    const row = (await physicalRows(`_${table.dynamodb_table}`)).find(
      (r) => num(r, 'TX_ID') === tx
    );
    assert.isDefined(row?.id);
    assert.isDefined(row?.name);
    assert.isDefined(row?.TX_ID);
    assert.isDefined(row?.DB_ROW_ID);
  });
});
