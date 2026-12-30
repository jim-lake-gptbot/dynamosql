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
USE _dynamodb;
DROP DATABASE mem_write_paths;
