-- INSERT cells mixing literals and async expressions (SLEEP, GET_LOCK): the async cell
-- suspends mid row; later cells must see earlier converted columns and session state
CREATE DATABASE IF NOT EXISTS iac_db;
USE iac_db;
CREATE TEMPORARY TABLE ac (id INT PRIMARY KEY, a INT, b INT, label VARCHAR(20));
SET @pre = 11;
INSERT INTO ac (id, a, b, label) VALUES (1, 5, SLEEP(0), CONCAT('v', a));
INSERT INTO ac (id, a, b, label) VALUES (2, SLEEP(0), a + @pre, 'x');
INSERT INTO ac (id, a, b, label) VALUES (3, 7, SLEEP(0), CONCAT(@pre, a, b));
INSERT INTO ac (id, a, b, label) VALUES (4, GET_LOCK('iac_lk', 0), a, IF(a = 1, 'held', 'not'));
SELECT RELEASE_LOCK('iac_lk');
INSERT INTO ac (id, a, b, label) VALUES (5, 50, a + 1, 'sync'), (6, 60, SLEEP(0) + a, 'mid'), (7, 70, a - 69, 'sync2');
INSERT INTO ac SET id = 8, a = SLEEP(0) + 3, b = a * 2, label = CONCAT('set', b);
REPLACE INTO ac (id, a, b, label) VALUES (6, 61, SLEEP(0), CONCAT('r', a));
REPLACE INTO ac (id, a, b, label) VALUES (7, 71, a, 'r7');
-- side effect (GET_LOCK) in an earlier cell must be visible to a later cell after the row suspends on an async cell
INSERT INTO ac (id, a, b, label) VALUES (9, GET_LOCK('iac_lk2', 0), SLEEP(0), IF(RELEASE_LOCK('iac_lk2') = 1, 'released', 'notheld'));
-- batch with fully synchronous rows on each side of the row that suspends mid row
INSERT INTO ac (id, a, b, label) VALUES (10, 100, a + 1, 'sync_a'), (11, IS_USED_LOCK('iac_lk2') IS NULL, SLEEP(0), IF(a = 1, 'susp', 'bad')), (12, 120, a - 119, 'sync_b');
SELECT IS_USED_LOCK('iac_lk2') IS NULL AS lock2_free;
SELECT id, a, b, label FROM ac ORDER BY id;
SET @pre = @pre + 1;
SELECT @pre AS state_after;
CREATE TEMPORARY TABLE ac_def (id INT PRIMARY KEY, a INT, b INT DEFAULT (a * 2), s VARCHAR(10) DEFAULT (CONCAT('d', a)));
INSERT INTO ac_def (id, a) VALUES (1, 10), (2, SLEEP(0)), (3, 5 + SLEEP(0));
INSERT INTO ac_def (id, a, b) VALUES (4, 2, DEFAULT), (5, 3, a + 100);
SELECT id, a, b, s FROM ac_def ORDER BY id;
DROP DATABASE iac_db;
