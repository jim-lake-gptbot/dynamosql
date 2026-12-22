import { test } from 'node:test';
import assert from 'node:assert';
import { Parser } from './parser-loader.mjs';

// Forms that MySQL 8.4 rejects with error 1064. Each one must throw in the release build and in
// the Peggy-only reference build (set NODE_SQL_PARSER_BUILD to select the build).
const parser = new Parser();

function assertRejected(sql: string) {
  assert.throws(() => parser.astify(sql), undefined, sql);
}

test('top-level comma in WHERE and HAVING is rejected', () => {
  assertRejected('SELECT a FROM t WHERE a = 1, b = 2');
  assertRejected('SELECT a FROM t HAVING a > 1, b < 2');
  assertRejected('UPDATE t SET a = 1 WHERE c = 1, d = 2');
  assertRejected('DELETE FROM t WHERE c = 1, d = 2');
  assertRejected('CREATE TABLE t2 AS SELECT a FROM t WHERE a = 1, b = 2');
});

test('INSERT and REPLACE reject QUICK', () => {
  assertRejected('INSERT QUICK INTO t (a) VALUES (1)');
  assertRejected('INSERT QUICK IGNORE INTO t (a) VALUES (1)');
  assertRejected('REPLACE QUICK INTO t (a) VALUES (1)');
});

test('SET without a target is rejected', () => {
  assertRejected('SET = 1');
  assertRejected('SET 1 = 2');
});

test('COUNT of t.* is rejected, with or without DISTINCT', () => {
  assertRejected('SELECT COUNT(t.*) FROM t');
  assertRejected('SELECT COUNT(DISTINCT t.*) FROM t');
});

test('comma before ON in a join is rejected', () => {
  assertRejected('SELECT * FROM a JOIN b, c ON a.x = b.x');
  assertRejected('SELECT * FROM a LEFT JOIN b, c ON a.x = b.x');
  assertRejected('SELECT * FROM a CROSS JOIN b, c ON a.x = b.x');
  assertRejected('SELECT * FROM a STRAIGHT_JOIN b, c ON a.x = b.x');
  assertRejected('SELECT * FROM t, t t2 ON t.a = t2.a');
  assertRejected('SELECT * FROM t JOIN t t2, t t3 ON t.a = t3.a');
});

test('JOIN with an alias and no ON, followed by NULL, is rejected', () => {
  assertRejected('SELECT * FROM t JOIN t t2 NULL ORDER BY t.a');
  assertRejected('SELECT * FROM t CROSS JOIN t t2 NULL ORDER BY t.a');
});

test('GO as a statement separator is rejected', () => {
  assertRejected('SELECT 1 GO SELECT 2');
  assertRejected('SET @x = 1 GO');
});

test('reserved word as first qualifier before a backquoted part is rejected', () => {
  assertRejected('SELECT mod.`a` FROM t');
  assertRejected('SELECT mod.`a`.`b c` FROM t');
  assertRejected('SELECT select.`a` FROM t');
});

test('LIMIT takes unsigned digits only', () => {
  assertRejected('SELECT id FROM t LIMIT 1e3');
  assertRejected('SELECT id FROM t LIMIT 1.5');
  assertRejected('SELECT id FROM t LIMIT .5');
  assertRejected('SELECT id FROM t LIMIT 1.');
  assertRejected('SELECT id FROM t LIMIT -1');
  assertRejected('SELECT id FROM t LIMIT +1');
  assertRejected('SELECT id FROM t LIMIT 0x1F');
  assertRejected('SELECT id FROM t LIMIT 2, 1e3');
});

test('SET TRANSACTION rejects DEFERRABLE, NOT DEFERRABLE, WITH CONSISTENT SNAPSHOT, and repeated modes', () => {
  assertRejected('SET TRANSACTION DEFERRABLE');
  assertRejected('SET TRANSACTION NOT DEFERRABLE');
  assertRejected('SET TRANSACTION WITH CONSISTENT SNAPSHOT');
  assertRejected('SET TRANSACTION READ ONLY, READ WRITE');
  assertRejected('SET TRANSACTION ISOLATION LEVEL READ COMMITTED, ISOLATION LEVEL SERIALIZABLE');
  assertRejected('SET TRANSACTION READ ONLY, READ ONLY');
  assertRejected('SET TRANSACTION');
});

test('LIMIT and OFFSET above 18446744073709551615 are rejected', () => {
  assertRejected('SELECT a FROM t LIMIT 18446744073709551616');
  assertRejected('SELECT a FROM t LIMIT 00018446744073709551616');
  assertRejected('SELECT a FROM t LIMIT 99999999999999999999');
  assertRejected('SELECT a FROM t LIMIT 1, 18446744073709551616');
  assertRejected('SELECT a FROM t LIMIT 18446744073709551616, 1');
  assertRejected('SELECT a FROM t LIMIT 1 OFFSET 18446744073709551616');
  assertRejected('SELECT a FROM t LIMIT 18446744073709551615 OFFSET 18446744073709551616');
});

test('backticked table qualifier is kept as a quoted value, not a string', () => {
  const ast = parser.astify('SELECT `mod`.`a` FROM t');
  assert.ok(!Array.isArray(ast));
  assert.deepStrictEqual(ast.columns[0].expr.table, { type: 'backticks_quote_string', value: 'mod' });
});

test('COUNT with a comma list and no DISTINCT is rejected', () => {
  assertRejected('SELECT COUNT(a,b) FROM t');
});

test('quantified comparison with an empty list or a non-comparison operator is rejected', () => {
  assertRejected('SELECT 1 FROM t WHERE a > ALL ()');
  assertRejected('SELECT 1 FROM t WHERE a LIKE ANY (SELECT 1)');
  assertRejected('SELECT 1 FROM t WHERE a <=> ALL (SELECT 1)');
});

test('ALTER TABLE rejects ENABLE KEYS combined with ANALYZE PARTITION', () => {
  assertRejected('ALTER TABLE t ENABLE KEYS, ANALYZE PARTITION p0');
});

test('COLLATE with no collation name after an equals sign is rejected', () => {
  assertRejected('SELECT CASE WHEN a THEN b ELSE c END COLLATE = x FROM t');
});

test('CREATE TABLE table option values must be valid literals', () => {
  assertRejected('CREATE TABLE t (a INT) checksum=yes');
  assertRejected('CREATE TABLE t (a INT) checksum=-1');
  assertRejected("CREATE TABLE t (a INT) checksum='1'");
  assertRejected('CREATE TABLE t (a INT) delay_key_write=default');
  assertRejected('CREATE TABLE t (a INT) checksum=0b1');
  assertRejected('CREATE TABLE t (a INT) checksum=1e');
});
