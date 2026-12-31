CREATE DATABASE IF NOT EXISTS mem_write_paths;
USE mem_write_paths;
-- ODKU batch: two different existing keys each hit twice in one statement with different
-- incoming values; expression mixes old row and incoming row; VALUES() reads a non-target
CREATE TEMPORARY TABLE wp (id INT PRIMARY KEY, v INT NOT NULL DEFAULT 0, grp INT, s VARCHAR(20));
INSERT INTO wp VALUES (1, 10, 1, 'a'), (2, 20, 2, 'b');
INSERT INTO wp (id, v, grp, s) VALUES (1, 5, 7, 'x'), (2, 6, 8, 'y'), (1, 3, 9, 'z'), (2, 4, 10, 'w') ON DUPLICATE KEY UPDATE v = v + VALUES(grp) + 1, s = VALUES(s);
SELECT ROW_COUNT() AS affected;
SELECT id, v, grp, s FROM wp ORDER BY id;
-- VALUES() on a column omitted from the insert column list resolves to its default
INSERT INTO wp (id, v) VALUES (1, 0) ON DUPLICATE KEY UPDATE s = CONCAT(IFNULL(s, '-'), ':', IFNULL(VALUES(grp), 'N')), grp = VALUES(grp);
SELECT id, v, grp, s FROM wp WHERE id = 1;
-- UPDATE matching zero rows: affectedRows 0, no error, table unchanged
UPDATE wp SET v = 999 WHERE id = 100;
SELECT ROW_COUNT() AS affected;
SELECT id, v, grp, s FROM wp ORDER BY id;
-- Multi-row UPDATE, later item reads a non-target column, bound per row
UPDATE wp SET v = v + 1, s = CONCAT(IFNULL(s, 'S'), ':', id) WHERE id IN (1, 2) AND v < 100;
SELECT ROW_COUNT() AS affected;
SELECT id, v, grp, s FROM wp ORDER BY id;
UPDATE wp SET v = v + SLEEP(0) WHERE id = 1;
INSERT INTO wp (id, v, grp, s) VALUES (9, SLEEP(0) + 5, grp, CONCAT('n', v));
REPLACE INTO wp (id, v, grp, s) VALUES (2, SLEEP(0) + 7, grp, CONCAT('r', v));
SELECT id, v, grp, s FROM wp ORDER BY id;
-- Per-row dynamic defaults across a multi-row INSERT, evaluated after async cells in earlier rows
CREATE TEMPORARY TABLE wpd (id INT PRIMARY KEY, a INT, b INT DEFAULT (a * 2), s VARCHAR(10) DEFAULT (CONCAT('d', a)), u CHAR(36) DEFAULT (UUID()));
INSERT INTO wpd (id, a) VALUES (1, 10), (2, SLEEP(0)), (3, 5 + SLEEP(0));
INSERT INTO wpd (id, a, b) VALUES (4, 2, DEFAULT), (5, 3, a + 100);
SELECT id, a, b, s, CHAR_LENGTH(u) AS ulen FROM wpd ORDER BY id;
SELECT COUNT(DISTINCT u) = 5 AS u_distinct, COUNT(*) = 5 AS n5 FROM wpd;
-- Chained single-table UPDATE: assignments apply left to right, a later item reads the value assigned by an earlier item
CREATE TEMPORARY TABLE wpc (id INT PRIMARY KEY, v INT NOT NULL, s VARCHAR(30));
INSERT INTO wpc VALUES (1, 1, 'a'), (2, 2, 'b'), (3, 3, 'c');
UPDATE wpc SET v = v + 10, s = CONCAT(s, ':', v) WHERE id IN (1, 2);
SELECT ROW_COUNT() AS affected;
SELECT id, v, s FROM wpc ORDER BY id;
-- Double assignment to the same column: the second item reads the first item's new value
UPDATE wpc SET v = v + 1, v = v * 2 WHERE id = 3;
SELECT ROW_COUNT() AS affected;
SELECT id, v, s FROM wpc ORDER BY id;
-- Multi-row chained UPDATE feeding the primary key column
UPDATE wpc SET v = v * 100, id = v WHERE id IN (1, 2);
SELECT ROW_COUNT() AS affected;
SELECT id, v, s FROM wpc ORDER BY id;
-- ODKU chained reference: a later item reads the value assigned by an earlier item in the same clause
CREATE TEMPORARY TABLE wpo (id INT PRIMARY KEY, v INT NOT NULL, s VARCHAR(30));
INSERT INTO wpo VALUES (1, 1, 'a'), (2, 2, 'b');
INSERT INTO wpo VALUES (1, 5, 'z'), (2, 6, 'y') ON DUPLICATE KEY UPDATE v = v + 1, s = CONCAT(s, ':', v), v = v + VALUES(v);
SELECT ROW_COUNT() AS affected;
SELECT id, v, s FROM wpo ORDER BY id;
-- ODKU double assignment to the same column: the second item reads the first item's new value
INSERT INTO wpo VALUES (1, 8, 'q') ON DUPLICATE KEY UPDATE v = v + 1, v = v * 2;
SELECT ROW_COUNT() AS affected;
SELECT id, v, s FROM wpo ORDER BY id;
-- A later item reads the CONVERTED value of the column assigned before it, across rounding and async suspension
CREATE TEMPORARY TABLE wpx (id INT PRIMARY KEY, v INT, d DECIMAL(6, 2), s VARCHAR(30));
INSERT INTO wpx VALUES (1, 3, 1.50, 'a'), (2, 4, 2.25, 'b');
UPDATE wpx SET v = '007', s = v WHERE id = 1;
SELECT ROW_COUNT() AS affected;
SELECT id, v, s FROM wpx WHERE id = 1;
UPDATE wpx SET d = '007.456', s = CONCAT(SLEEP(0), d) WHERE id = 1;
SELECT id, d, s FROM wpx WHERE id = 1;
-- Double assignment that returns the column to its old value is not a change
UPDATE wpx SET v = v + 1, v = v - 1 WHERE id = 2;
SELECT ROW_COUNT() AS affected;
SELECT id, v FROM wpx WHERE id = 2;
-- ODKU carries the converted value into a later item while VALUES() keeps the incoming row
INSERT INTO wpx VALUES (2, 91, 3.25, 'x') ON DUPLICATE KEY UPDATE v = '008', s = CONCAT(v, '/', VALUES(v));
SELECT ROW_COUNT() AS affected;
SELECT id, v, s FROM wpx WHERE id = 2;
INSERT INTO wpx (id, v) VALUES (2, 8) ON DUPLICATE KEY UPDATE v = v + 1, v = v - 1;
SELECT ROW_COUNT() AS affected;
SELECT id, v FROM wpx WHERE id = 2;
-- Async suspension inside the ODKU clause: a later item reads the converted value the clause already stored for its column
INSERT INTO wpx (id, v) VALUES (2, 9) ON DUPLICATE KEY UPDATE v = v + SLEEP(0), s = CONCAT(s, ':', v, '/', VALUES(v));
SELECT ROW_COUNT() AS affected;
SELECT id, v, s FROM wpx WHERE id = 2;
INSERT INTO wpx (id, v) VALUES (2, 99) ON DUPLICATE KEY UPDATE v = '008', s = CONCAT(v, SLEEP(0), VALUES(v));
SELECT ROW_COUNT() AS affected;
SELECT id, v, s FROM wpx WHERE id = 2;
-- IGNORE variants: a net-zero double assignment is still not a change
UPDATE IGNORE wpx SET v = v + 1, v = v - 1 WHERE id = 1;
SELECT ROW_COUNT() AS affected;
SELECT id, v FROM wpx WHERE id = 1;
INSERT IGNORE INTO wpx (id, v) VALUES (1, 77) ON DUPLICATE KEY UPDATE v = v + 1, v = v - 1;
SELECT ROW_COUNT() AS affected;
SELECT id, v FROM wpx WHERE id = 1;
-- Carry-skip analysis: no later item reads an earlier assignment, one read, and two reads
CREATE TEMPORARY TABLE wpy (id INT PRIMARY KEY, a INT, b INT, c VARCHAR(40));
INSERT INTO wpy VALUES (1, 1, 1, 'z');
UPDATE wpy SET a = 5, b = 6 WHERE id = 1;
SELECT ROW_COUNT() AS affected;
SELECT id, a, b, c FROM wpy WHERE id = 1;
UPDATE wpy SET a = a + 1, b = a WHERE id = 1;
SELECT ROW_COUNT() AS affected;
SELECT id, a, b FROM wpy WHERE id = 1;
UPDATE wpy SET a = '007', b = '008', c = CONCAT(a, b) WHERE id = 1;
SELECT ROW_COUNT() AS affected;
SELECT id, a, b, c FROM wpy WHERE id = 1;
UPDATE wpy SET a = SLEEP(0) + 1, b = a * 2, c = CONCAT(c, ':', b) WHERE id = 1;
SELECT ROW_COUNT() AS affected;
SELECT id, a, b, c FROM wpy WHERE id = 1;
-- UPDATE with DEFAULT must see the NEW value of a column assigned earlier in the same statement
UPDATE wpd SET a = 100, b = DEFAULT WHERE id = 1;
SELECT ROW_COUNT() AS affected;
SELECT id, a, b, s, CHAR_LENGTH(u) AS ulen FROM wpd WHERE id = 1;
UPDATE wpd SET a = 200, b = DEFAULT, s = DEFAULT WHERE id = 2;
SELECT ROW_COUNT() AS affected;
SELECT id, a, b, s, CHAR_LENGTH(u) AS ulen FROM wpd WHERE id = 2;
UPDATE wpd SET b = DEFAULT, a = 500 WHERE id = 3;
SELECT ROW_COUNT() AS affected;
SELECT id, a, b, s, CHAR_LENGTH(u) AS ulen FROM wpd WHERE id = 3;
-- REPLACE affected counts: identical with a single key is 1, identical with PK+UNIQUE is 2, multi-victim and same-statement same-key are 3
CREATE TEMPORARY TABLE wpr (id INT PRIMARY KEY, v INT, u INT UNIQUE);
INSERT INTO wpr VALUES (1,10,100),(2,20,200);
REPLACE INTO wpr VALUES (3,30,300);
SELECT ROW_COUNT() AS affected;
REPLACE INTO wpr VALUES (1,10,100);
SELECT ROW_COUNT() AS affected;
REPLACE INTO wpr VALUES (2,40,200);
SELECT ROW_COUNT() AS affected;
REPLACE INTO wpr VALUES (1,50,40);
SELECT ROW_COUNT() AS affected;
SELECT id, v, u FROM wpr ORDER BY id;
CREATE TEMPORARY TABLE wpr1 (id INT PRIMARY KEY, v INT);
INSERT INTO wpr1 VALUES (1,1);
REPLACE INTO wpr1 VALUES (1,1);
SELECT ROW_COUNT() AS affected;
REPLACE INTO wpr1 VALUES (2,2),(2,3);
SELECT ROW_COUNT() AS affected;
SELECT id, v FROM wpr1 ORDER BY id;
-- ODKU changed then changed back across statements counts 2 for each; a same-item-list chain is net-zero
INSERT INTO wpr1 (id, v) VALUES (2,4) ON DUPLICATE KEY UPDATE v = v + 1;
SELECT ROW_COUNT() AS affected;
INSERT INTO wpr1 (id, v) VALUES (2,4) ON DUPLICATE KEY UPDATE v = v - 1;
SELECT ROW_COUNT() AS affected;
INSERT INTO wpr1 (id, v) VALUES (2,4) ON DUPLICATE KEY UPDATE v = v + 3, v = v - 3;
SELECT ROW_COUNT() AS affected;
SELECT id, v FROM wpr1 ORDER BY id;
-- Multi-table UPDATE matching one row through two join rows counts and applies the row once
CREATE TEMPORARY TABLE wpk (id INT PRIMARY KEY, v INT NOT NULL DEFAULT 0, w VARCHAR(20));
CREATE TEMPORARY TABLE wpm (mk INT PRIMARY KEY, m INT);
INSERT INTO wpk VALUES (1,5,'x');
INSERT INTO wpm VALUES (1,5),(2,6);
UPDATE wpk, wpm SET wpk.v = wpk.v + wpm.m WHERE wpk.id = 1 AND wpm.m > 0;
SELECT ROW_COUNT() AS affected;
SELECT id, v FROM wpk WHERE id = 1;
UPDATE wpk, wpm SET wpk.v = wpk.v, wpk.w = 'k' WHERE wpk.id = 1 AND wpm.m > 0;
SELECT ROW_COUNT() AS affected;
SELECT id, v, w FROM wpk WHERE id = 1;
-- Round-trips of the stored value through text forms are not changes (affected 1, changed 0)
CREATE TEMPORARY TABLE wpe (id INT PRIMARY KEY, v INT, tm TIME, d DATE, js JSON, vb VARBINARY(10));
INSERT INTO wpe VALUES (1,1,'01:00:00','2024-02-29','{"a":1,"b":2}',x'0102');
UPDATE wpe SET v = '01', tm = '1:00', d = '2024-02-29', js = '{"b":2,"a":1}', vb = CAST(vb AS CHAR) WHERE id = 1;
SELECT ROW_COUNT() AS affected;
UPDATE wpe SET v = v, d = CAST(d AS CHAR) WHERE id = 1;
SELECT ROW_COUNT() AS affected;
UPDATE wpe SET v = NULL WHERE id = 1;
UPDATE wpe SET v = NULL WHERE id = 1;
SELECT ROW_COUNT() AS affected;
INSERT INTO wpe (id) VALUES (1) ON DUPLICATE KEY UPDATE js = CAST(js AS CHAR), vb = CAST(vb AS BINARY), tm = '1:00';
SELECT ROW_COUNT() AS affected;
SELECT id, v, CAST(tm AS CHAR) AS tm, CAST(d AS CHAR) AS d, HEX(vb) AS vb_hex FROM wpe WHERE id = 1;
INSERT IGNORE INTO wpe (id) VALUES (1);
SELECT ROW_COUNT() AS affected;
DELETE FROM wpe WHERE id = 99;
DELETE FROM wpe ORDER BY id LIMIT 5;
DELETE FROM wpm LIMIT 5;
SELECT COUNT(*) AS n FROM wpe;
-- REPLACE on a keyless table behaves as a plain INSERT; MySQL does not treat it as a replace
CREATE TEMPORARY TABLE wpnk (v INT);
INSERT INTO wpnk VALUES (1);
REPLACE INTO wpnk VALUES (1);
SELECT ROW_COUNT() AS affected;
SELECT COUNT(*) AS n FROM wpnk;
REPLACE INTO wpnk VALUES (2), (2), (3);
SELECT ROW_COUNT() AS affected;
SELECT v, COUNT(*) AS c FROM wpnk GROUP BY v ORDER BY v;
-- UPDATE/DELETE row selection honors ORDER BY/LIMIT on non-key columns and expressions (memory fast paths must not drop them)
CREATE TEMPORARY TABLE wpq (id INT PRIMARY KEY, v INT, s VARCHAR(20));
INSERT INTO wpq VALUES (1, 4, 'a'), (2, 2, 'b'), (3, 3, 'c'), (4, 1, 'd');
UPDATE wpq SET s = 'U1' WHERE id IN (1, 2, 3) ORDER BY id DESC LIMIT 2;
SELECT ROW_COUNT() AS affected;
UPDATE wpq SET s = 'U2' WHERE id IN (1, 2, 3, 4) ORDER BY v LIMIT 2;
SELECT ROW_COUNT() AS affected;
UPDATE wpq SET s = 'U3' WHERE id IN (1, 2, 3, 4) ORDER BY v * -1 LIMIT 1;
SELECT ROW_COUNT() AS affected;
UPDATE IGNORE wpq SET s = 'U4' WHERE id IN (1, 2, 3, 4) ORDER BY id LIMIT 1;
SELECT ROW_COUNT() AS affected;
UPDATE wpq SET s = 'U5' WHERE id IN (1, 2, 3) ORDER BY id LIMIT 0;
SELECT ROW_COUNT() AS affected;
SELECT id, v, s FROM wpq ORDER BY id;
DELETE FROM wpq WHERE id IN (1, 2, 3, 4) ORDER BY v DESC LIMIT 1;
SELECT ROW_COUNT() AS affected;
SELECT id FROM wpq ORDER BY id;
-- transaction row selection sees the statement's own prior writes, including through ORDER BY/LIMIT
BEGIN;
UPDATE wpq SET v = 9 WHERE id = 1;
UPDATE wpq SET v = v + 1 WHERE id = 1;
SELECT ROW_COUNT() AS affected;
SELECT v FROM wpq WHERE id = 1;
UPDATE wpq SET v = v * 2 WHERE id IN (1, 2) ORDER BY v LIMIT 1;
SELECT ROW_COUNT() AS affected;
DELETE FROM wpq WHERE id = 2;
SELECT COUNT(*) AS cnt FROM wpq;
ROLLBACK;
SELECT id, v FROM wpq ORDER BY id;
-- Column-name case identity: assignments, VALUES() and DEFAULT() written in a different case than the definition
CREATE TEMPORARY TABLE wpcase (id INT PRIMARY KEY, v INT NOT NULL DEFAULT 0, s VARCHAR(20));
INSERT INTO wpcase (ID, V, S) VALUES (1, 10, 'a'), (2, 20, 'b');
SELECT Id, V, S FROM wpcase ORDER BY Id;
UPDATE wpcase SET V = 5, v = 7 WHERE ID = 1;
SELECT ROW_COUNT() AS affected;
SELECT id, v, s FROM wpcase ORDER BY id;
UPDATE wpcase SET V = V + 1, v = V - 1 WHERE ID = 2;
SELECT ROW_COUNT() AS affected;
SELECT id, v, s FROM wpcase ORDER BY id;
UPDATE wpcase SET V = 30, S = CONCAT(S, ':', V) WHERE ID = 1;
SELECT ROW_COUNT() AS affected;
SELECT id, v, s FROM wpcase ORDER BY id;
UPDATE wpcase SET V = DEFAULT, S = DEFAULT(V) WHERE ID = 2;
SELECT ROW_COUNT() AS affected;
SELECT id, v, s FROM wpcase ORDER BY id;
INSERT INTO wpcase (ID, V) VALUES (1, 100) ON DUPLICATE KEY UPDATE V = VALUES(V), S = CONCAT(S, '=', V);
SELECT ROW_COUNT() AS affected;
SELECT id, v, s FROM wpcase ORDER BY id;
INSERT INTO wpcase SET ID = 3, V = 5, S = CONCAT(S, ':', V);
SELECT ROW_COUNT() AS affected;
SELECT id, v, s FROM wpcase ORDER BY id;
REPLACE INTO wpcase (ID, V) VALUES (1, 4);
SELECT ROW_COUNT() AS affected;
SELECT id, v, s FROM wpcase ORDER BY id;
DELETE FROM wpcase WHERE ID = 2;
SELECT ROW_COUNT() AS affected;
SELECT COUNT(*) AS n FROM wpcase;
DROP TABLE wpcase;
-- Column definitions written in a case other than lower case must keep their values
CREATE TEMPORARY TABLE wpmd (Id INT PRIMARY KEY, Val VARCHAR(10), Num INT NOT NULL DEFAULT 7, Dyn INT DEFAULT (Num + 1));
INSERT INTO wpmd (Id, Val) VALUES (1, 'x');
INSERT INTO wpmd (id, val) VALUES (2, 'y');
SELECT Id, Val, Num, Dyn FROM wpmd ORDER BY Id;
INSERT INTO wpmd (Id, Val) SELECT 3, 's';
SELECT Id, Val, Num, Dyn FROM wpmd ORDER BY Id;
INSERT INTO wpmd (Id, Val) VALUES (1, 'z') ON DUPLICATE KEY UPDATE Val = CONCAT(Val, '!');
SELECT ROW_COUNT() AS affected;
REPLACE INTO wpmd (Id, Val) VALUES (2, 'r');
SELECT ROW_COUNT() AS affected;
SELECT Id, Val, Num, Dyn FROM wpmd ORDER BY Id;
DROP TABLE wpmd;
CREATE TEMPORARY TABLE wpma (ID INT AUTO_INCREMENT PRIMARY KEY, Nm VARCHAR(6) UNIQUE);
INSERT INTO wpma (Nm) VALUES ('a'), ('b');
SELECT ID, Nm FROM wpma ORDER BY ID;
INSERT INTO wpma (ID, Nm) VALUES (9, 'c');
SELECT ROW_COUNT() AS affected;
SELECT ID, Nm FROM wpma ORDER BY ID;
DROP TABLE wpma;
USE _dynamodb;
DROP DATABASE mem_write_paths;
