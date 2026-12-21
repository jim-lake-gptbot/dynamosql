// Generate a mysql client script. It creates its own empty schema, prepares the cases,
// reports only mismatches, and drops the schema. No DELETE is ever executed.
import { randomUUID } from 'node:crypto';
import { cases } from '../test/types/mysql/delete-cases.ts';

const mode = process.argv[2] ?? '--input';
if (mode !== '--input' && mode !== '--printed') throw new Error('Expected --input or --printed');
const schema = 'zz_delete_' + randomUUID().replaceAll('-', '');
const lines = [
  'CREATE DATABASE ' + schema + ';',
  'USE ' + schema + ';',
  'SET NAMES utf8mb4;',
  'CREATE TABLE a(id INT PRIMARY KEY, v INT, s VARCHAR(50), j JSON) PARTITION BY HASH(id) PARTITIONS 2;',
  'CREATE TABLE b(id INT PRIMARY KEY);',
  'CREATE TABLE c LIKE b;',
];

const names = new Set(cases.filter(c => c.group === 'name').map(c => c.targets![0]));
for (const name of names) lines.push('CREATE TABLE `' + name.replaceAll('`', '``') + '` LIKE b;');

lines.push(
  'CREATE TABLE results (k INT PRIMARY KEY, expected INT, actual INT, statement_text TEXT);',
  'DELIMITER $$',
  'CREATE PROCEDURE check_sql(IN n INT, IN wanted INT, IN s TEXT) BEGIN ' +
    'DECLARE e INT DEFAULT 0; ' +
    'DECLARE CONTINUE HANDLER FOR SQLEXCEPTION BEGIN GET DIAGNOSTICS CONDITION 1 e = MYSQL_ERRNO; END; ' +
    'SET @s=s; PREPARE p FROM @s; IF e=0 THEN DEALLOCATE PREPARE p; END IF; ' +
    'INSERT INTO results VALUES (n,wanted,e,s); END$$',
  'DELIMITER ;',
);

function prepare(sql: string, expected: number) {
  const text = sql.replaceAll('zz_delete_probe', schema);
  const hex = Buffer.from(text).toString('hex');
  lines.push('CALL check_sql(' + lines.length + ', ' + expected + ', CONVERT(0x' + hex + ' USING utf8mb4));');
}

if (mode === '--input') {
  for (const c of cases) prepare(c.sql, c.valid ? 0 : 1064);
} else {
  // Collect everything before emitting SQL. A parser failure must make generation fail.
  const { Parser } = await import('../build/mysql.mjs');
  const { Parser: Peggy } = await import('../bench-results/peggy-build/mysql.mjs');
  const opts = { database: 'MySQL' };
  const printed = new Set<string>();
  for (const parser of [new Parser(), new Peggy()]) {
    for (const c of cases) {
      if (!c.valid) continue;
      for (const ast of [parser.astify(c.sql, opts), parser.parse(c.sql, opts).ast]) {
        printed.add(parser.sqlify(ast, opts));
      }
    }
  }
  for (const sql of printed) prepare(sql, 0);
}

lines.push(
  'SELECT * FROM results WHERE actual <> expected ORDER BY k;',
  'DROP DATABASE ' + schema + ';',
);
console.log(lines.join('\n'));
