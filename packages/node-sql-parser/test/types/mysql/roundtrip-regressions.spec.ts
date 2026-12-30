import { test } from 'node:test';
import assert from 'node:assert';
import { Parser } from './parser-loader.mjs';

const parser = new Parser();

// Each case: astify(sql) -> sqlify -> exact expected SQL, then astify(expected) must give the same AST.
function assertRoundTrip(sql: string, expected: string) {
  const ast = parser.astify(sql, { database: 'mysql' });
  const output = parser.sqlify(ast, { database: 'mysql' });
  assert.strictEqual(output, expected, sql);
  const reparsed = parser.astify(output, { database: 'mysql' });
  assert.deepStrictEqual(reparsed, ast, `AST changed after reparse: ${output}`);
  assert.strictEqual(parser.sqlify(reparsed, { database: 'mysql' }), expected);
}

// For the row alias cases, sqlify writes the bare qualifier `new.a` as `new`.`a`. The parser then returns
// that qualifier as a backticks_quote_string node, not a plain string, so the AST differs in
// ColumnRefItem.table. This is intended typed behaviour: types/mysql.d.ts ColumnRefItem.table is
// `string | QuotedName`, and a quoted qualifier keeps its quoting. For these cases the check is the exact
// output and a stable second sqlify of the reparsed AST.
function assertRoundTripQuotedQualifier(sql: string, expected: string) {
  const ast = parser.astify(sql, { database: 'mysql' });
  const output = parser.sqlify(ast, { database: 'mysql' });
  assert.strictEqual(output, expected, sql);
  const reparsed = parser.astify(output, { database: 'mysql' });
  assert.strictEqual(parser.sqlify(reparsed, { database: 'mysql' }), expected);
}

function assertSameAst(bareSql: string, quotedSql: string) {
  const bare = parser.astify(bareSql, { database: 'mysql' });
  const quoted = parser.astify(quotedSql, { database: 'mysql' });
  assert.deepStrictEqual(quoted, bare, quotedSql);
}

// R1: backtick-quoted names that sqlify emits must reparse.
test('DROP CHECK and DROP CONSTRAINT accept a quoted name', () => {
  assertSameAst('ALTER TABLE users DROP CHECK chk_age', 'ALTER TABLE users DROP CHECK `chk_age`');
  assertSameAst('ALTER TABLE users DROP CONSTRAINT chk_age', 'ALTER TABLE users DROP CONSTRAINT `chk_age`');
  assertRoundTrip('ALTER TABLE users DROP CHECK chk_age', 'ALTER TABLE `users` DROP CHECK `chk_age`');
  assertRoundTrip('ALTER TABLE users DROP CONSTRAINT chk_age', 'ALTER TABLE `users` DROP CONSTRAINT `chk_age`');
});

test('DROP DATABASE and DROP SCHEMA accept a quoted name', () => {
  assertSameAst('DROP DATABASE mydb', 'DROP DATABASE `mydb`');
  assertSameAst('DROP SCHEMA IF EXISTS myschema', 'DROP SCHEMA IF EXISTS `myschema`');
  assertRoundTrip('DROP DATABASE mydb', 'DROP DATABASE `mydb`');
  assertRoundTrip('DROP SCHEMA IF EXISTS myschema', 'DROP SCHEMA IF EXISTS `myschema`');
});

test('SHOW TABLES, FULL TABLES and TABLE STATUS accept a quoted FROM or IN database', () => {
  assertSameAst('SHOW TABLES FROM mysql', 'SHOW TABLES FROM `mysql`');
  assertSameAst('SHOW TABLES IN zz_parser_chk', 'SHOW TABLES IN `zz_parser_chk`');
  assertRoundTrip('SHOW TABLES FROM mysql LIKE \'t%\'', 'SHOW TABLES FROM `mysql` LIKE \'t%\'');
  assertRoundTrip('SHOW FULL TABLES FROM mysql WHERE Table_type = \'BASE TABLE\'', 'SHOW FULL TABLES FROM `mysql` WHERE `Table_type` = \'BASE TABLE\'');
  assertRoundTrip('SHOW TABLE STATUS IN zz_parser_chk LIKE \'t\'', 'SHOW TABLE STATUS FROM `zz_parser_chk` LIKE \'t\'');
});

test('INSERT row alias accepts a quoted name, with and without column list', () => {
  assertSameAst(
    "INSERT INTO t (a, b) VALUES (1, 'x') AS new ON DUPLICATE KEY UPDATE a = new.a",
    "INSERT INTO t (a, b) VALUES (1, 'x') AS `new` ON DUPLICATE KEY UPDATE a = new.a",
  );
  assertSameAst(
    "INSERT INTO t (a, b) VALUES (1, 'x') AS new (x, y) ON DUPLICATE KEY UPDATE a = new.x",
    "INSERT INTO t (a, b) VALUES (1, 'x') AS `new` (x, y) ON DUPLICATE KEY UPDATE a = new.x",
  );
  assertRoundTripQuotedQualifier(
    "INSERT INTO t (a, b) VALUES (1, 'x') AS new ON DUPLICATE KEY UPDATE a = new.a",
    "INSERT INTO `t` (a, b) VALUES (1,'x') AS `new` ON DUPLICATE KEY UPDATE `a` = `new`.`a`"
  );
  assertRoundTripQuotedQualifier(
    "INSERT INTO t (a, b) VALUES (1, 'x') AS new (x, y) ON DUPLICATE KEY UPDATE a = new.x",
    "INSERT INTO `t` (a, b) VALUES (1,'x') AS `new` (`x`, `y`) ON DUPLICATE KEY UPDATE `a` = `new`.`x`"
  );
});

test('INSERT ... SET row alias accepts a quoted name', () => {
  assertRoundTripQuotedQualifier(
    'INSERT INTO t SET a = 1 AS new ON DUPLICATE KEY UPDATE a = new.a',
    'INSERT INTO `t` SET `a` = 1 AS `new` ON DUPLICATE KEY UPDATE `a` = `new`.`a`'
  );
});

test('hinted INSERT row alias round trips', () => {
  assertRoundTripQuotedQualifier(
    'INSERT /*+ QB_NAME(q) */ INTO t (a, b) VALUES (1, \'x\') AS new ON DUPLICATE KEY UPDATE a = new.a',
    'INSERT /*+ QB_NAME(`q`) */ INTO `t` (a, b) VALUES (1,\'x\') AS `new` ON DUPLICATE KEY UPDATE `a` = `new`.`a`'
  );
});

// R2: sqlify must keep information the parser stored.
test('ALTER COLUMN SET VISIBLE and SET INVISIBLE emit ALTER COLUMN', () => {
  assertRoundTrip('ALTER TABLE t ALTER COLUMN a SET VISIBLE', 'ALTER TABLE `t` ALTER COLUMN `a` SET VISIBLE');
  assertRoundTrip('ALTER TABLE t ALTER COLUMN a SET INVISIBLE', 'ALTER TABLE `t` ALTER COLUMN `a` SET INVISIBLE');
});

test('RENAME INDEX and RENAME KEY keep the old name', () => {
  assertRoundTrip('ALTER TABLE t RENAME INDEX a TO b', 'ALTER TABLE `t` RENAME INDEX `a` TO `b`');
  assertRoundTrip('ALTER TABLE t RENAME KEY a TO b', 'ALTER TABLE `t` RENAME KEY `a` TO `b`');
});

test('CREATE INDEX USING before ON moves USING after column list', () => {
  assertRoundTrip('CREATE INDEX idx USING BTREE ON t (col)', 'CREATE INDEX `idx` ON `t` (`col`) USING BTREE');
  assertRoundTrip('CREATE INDEX idx USING HASH ON t (col)', 'CREATE INDEX `idx` ON `t` (`col`) USING HASH');
  assertRoundTrip('CREATE UNIQUE INDEX idx_u USING BTREE ON t (col)', 'CREATE UNIQUE INDEX `idx_u` ON `t` (`col`) USING BTREE');
});

test('GRANT multi-word privileges are emitted in full', () => {
  assertRoundTrip('GRANT CREATE VIEW ON mydb.* TO user1', 'GRANT CREATE VIEW ON `mydb`.* TO \'user1\'');
  assertRoundTrip('GRANT SHOW VIEW ON mydb.* TO user1', 'GRANT SHOW VIEW ON `mydb`.* TO \'user1\'');
  assertRoundTrip('GRANT CREATE VIEW, SHOW VIEW ON mydb.* TO user1', 'GRANT CREATE VIEW, SHOW VIEW ON `mydb`.* TO \'user1\'');
  assertRoundTrip('GRANT GRANT OPTION ON mydb.* TO user1', 'GRANT GRANT OPTION ON `mydb`.* TO \'user1\'');
  assertRoundTrip('GRANT GRANT OPTION ON TABLE mydb.users TO user1', 'GRANT GRANT OPTION ON TABLE `mydb`.`users` TO \'user1\'');
});

test('CREATE USER keeps the IDENTIFIED WITH plugin name', () => {
  const sql = 'CREATE USER \'user\'@\'localhost\' IDENTIFIED WITH mysql_native_password AS \'*hash\'';
  const ast = parser.astify(sql, { database: 'mysql' });
  assert.strictEqual(ast.user[0].auth_option.auth_plugin, 'mysql_native_password');
  assertRoundTrip(sql, 'CREATE USER \'user\'@\'localhost\' IDENTIFIED WITH mysql_native_password AS \'*hash\'');
});

test('SHOW BINARY LOG STATUS keeps LOG', () => {
  assertRoundTrip('SHOW BINARY LOG STATUS', 'SHOW BINARY LOG STATUS');
});

test('LOAD DATA CHARACTER SET keeps the charset name', () => {
  assertRoundTrip(
    'LOAD DATA INFILE \'/tmp/data.csv\' INTO TABLE users CHARACTER SET utf8mb4',
    'LOAD DATA INFILE \'/tmp/data.csv\' INTO TABLE `users` CHARACTER SET utf8mb4',
  );
});

test('consecutive unary minus is separated so it is not read as a comment', () => {
  assertRoundTrip(
    'SELECT - -INTERVAL 1 DAY + NOW()',
    'SELECT - -INTERVAL 1 DAY + NOW()',
  );
});

// P1: ADD PARTITION bounds and names.
// The bound grammar unwraps a one-value group, so all three forms share one AST and one text.
test('ADD PARTITION bound tuples collapse to the canonical flat list', () => {
  const expected = 'ALTER TABLE `t` ADD PARTITION (PARTITION `p1` VALUES LESS THAN (20, 20))';
  assertRoundTrip('ALTER TABLE `t` ADD PARTITION (PARTITION `p1` VALUES LESS THAN ((20), (20)))', expected);
  assertRoundTrip('ALTER TABLE `t` ADD PARTITION (PARTITION `p1` VALUES LESS THAN ((20), 20))', expected);
  assertRoundTrip('ALTER TABLE `t` ADD PARTITION (PARTITION `p1` VALUES LESS THAN (20, 20))', expected);
});

test('ADD PARTITION nested tuples print in full, not as [object Object]', () => {
  assertRoundTrip(
    'ALTER TABLE t ADD PARTITION (PARTITION p4 VALUES LESS THAN ((30, 40), 10))',
    'ALTER TABLE `t` ADD PARTITION (PARTITION `p4` VALUES LESS THAN ((30, 40), 10))',
  );
  assertRoundTrip(
    'ALTER TABLE t ADD PARTITION (PARTITION p4 VALUES LESS THAN ((1, 2), (3, 4)))',
    'ALTER TABLE `t` ADD PARTITION (PARTITION `p4` VALUES LESS THAN ((1, 2), (3, 4)))',
  );
  assertRoundTrip(
    'ALTER TABLE t ADD PARTITION (PARTITION p3 VALUES LESS THAN (((1, 2), 3), 4))',
    'ALTER TABLE `t` ADD PARTITION (PARTITION `p3` VALUES LESS THAN (((1, 2), 3), 4))',
  );
});

test('ADD PARTITION names are always backticked, so a name with a space round trips', () => {
  assertRoundTrip(
    'ALTER TABLE t ADD PARTITION (PARTITION `my part` VALUES LESS THAN (30))',
    'ALTER TABLE `t` ADD PARTITION (PARTITION `my part` VALUES LESS THAN (30))',
  );
});

test('CREATE RANGE COLUMNS bound with a tuple item prints the tuple', () => {
  assertRoundTrip(
    'CREATE TABLE t (a INT, b INT) PARTITION BY RANGE COLUMNS(a,b) (PARTITION p0 VALUES LESS THAN ((1, 2), 3))',
    'CREATE TABLE `t` (`a` INT, `b` INT) PARTITION BY RANGE COLUMNS (`a`, `b`) (PARTITION `p0` VALUES LESS THAN ((1, 2), 3))',
  );
});

test('SET CHARACTER SET prints the bare charset name', () => {
  assertRoundTrip('SET CHARACTER SET utf8mb4', 'SET CHARACTER SET utf8mb4');
});
