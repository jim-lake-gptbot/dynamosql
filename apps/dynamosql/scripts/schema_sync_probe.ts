import { createSession } from '../src/session';
import { DynamoDBClient, ListTablesCommand } from '@aws-sdk/client-dynamodb';
import { testNamespace } from '../test/test_namespace';

const [mode, namespaceArg] = process.argv.slice(2);
const namespace =
  namespaceArg ??
  `${testNamespace()}_kiro${Math.random().toString(36).slice(2, 10)}`;

function session(database?: string) {
  return createSession({
    namespace,
    database,
    decimalNumbers: true,
    resultObjects: true,
    multipleStatements: true,
    dateStrings: true,
    charset: 'utf8mb4',
  } as any);
}

function run(sql: string, database?: string): Promise<unknown> {
  const s = session(database);
  return new Promise((resolve, reject) => {
    s.query({ sql }, (err: unknown, results: unknown) => {
      s.destroy();
      if (err) {
        reject(err);
      } else {
        resolve(results);
      }
    });
  });
}

async function listTables(): Promise<string[]> {
  const client = new DynamoDBClient({ region: process.env.AWS_REGION });
  const names: string[] = [];
  let start: string | undefined;
  do {
    const out = await client.send(
      new ListTablesCommand({ ExclusiveStartTableName: start, Limit: 100 })
    );
    names.push(...(out.TableNames ?? []));
    start = out.LastEvaluatedTableName;
  } while (start);
  return names.filter((n) => n.includes(namespace));
}

async function main() {
  console.log('namespace', namespace);
  if (mode === 'a') {
    console.log('before', (await listTables()).length);
    console.log('show databases', JSON.stringify(await run('SHOW DATABASES')));
    try {
      await run('SELECT 1 FROM nonexistent_db.t');
    } catch (err) {
      console.log('select error', (err as Error).message);
    }
    console.log('after', (await listTables()).length, await listTables());
  } else if (mode === 'b') {
    console.log(
      'show tables',
      JSON.stringify(await run('SHOW TABLES FROM mvcc_boot'))
    );
    console.log(
      'info schema',
      JSON.stringify(
        await run(
          "SELECT table_schema, table_name FROM information_schema.TABLES WHERE table_schema = 'mvcc_boot'"
        )
      )
    );
  } else if (mode === 'c_create') {
    await run('CREATE DATABASE sync_probe');
    await run('CREATE TABLE sync_probe.t1 (id INT PRIMARY KEY) ENGINE=mvcc');
    console.log('created');
  } else if (mode === 'c_list') {
    console.log(
      'list dbs',
      JSON.stringify(await run('SHOW DATABASES LIKE "sync_probe"'))
    );
    console.log(
      'list tables',
      JSON.stringify(await run('SHOW TABLES FROM sync_probe'))
    );
  } else if (mode === 'c_drop') {
    await run('DROP TABLE sync_probe.t1');
    console.log('dropped table');
  } else if (mode === 'c_check') {
    console.log(
      'dbs after',
      JSON.stringify(await run('SHOW DATABASES LIKE "sync_probe"'))
    );
    console.log(
      'tables after',
      JSON.stringify(await run('SHOW TABLES FROM sync_probe'))
    );
  } else if (mode === 'd') {
    await run('CREATE DATABASE local_only');
    console.log(
      'show',
      JSON.stringify(await run('SHOW DATABASES LIKE "local_only"'))
    );
    await run('DROP DATABASE local_only');
  }
}
void main().catch((err) => {
  console.log('FAILED', err);
  process.exitCode = 1;
});
