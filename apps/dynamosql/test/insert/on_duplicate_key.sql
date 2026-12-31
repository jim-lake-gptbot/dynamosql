-- Memory engine: single primary key
CREATE DATABASE IF NOT EXISTS odku_mem_test;
USE odku_mem_test;
CREATE TEMPORARY TABLE odku_mem (id INT PRIMARY KEY, c INT, s VARCHAR(10));
INSERT INTO odku_mem (id, c, s) VALUES (1, 1, 'a') ON DUPLICATE KEY UPDATE c = c + 1;
SELECT * FROM odku_mem ORDER BY id;
INSERT INTO odku_mem (id, c, s) VALUES (1, 5, 'b') ON DUPLICATE KEY UPDATE c = c + 1;
SELECT * FROM odku_mem ORDER BY id;
INSERT INTO odku_mem (id, c, s) VALUES (1, 5, 'b') ON DUPLICATE KEY UPDATE c = c;
SELECT * FROM odku_mem ORDER BY id;
INSERT INTO odku_mem (id, c, s) VALUES (1, 5, 'b') ON DUPLICATE KEY UPDATE c = VALUES(c), s = VALUES(s);
SELECT * FROM odku_mem ORDER BY id;
INSERT INTO odku_mem (id, c, s) VALUES (1, 5, 'z') ON DUPLICATE KEY UPDATE c = VALUES(c), s = VALUES(s);
SELECT * FROM odku_mem ORDER BY id;
INSERT INTO odku_mem (id, c, s) VALUES (2, 7, 'x') ON DUPLICATE KEY UPDATE c = c * 100;
SELECT * FROM odku_mem ORDER BY id;
INSERT INTO odku_mem (id, c, s) VALUES (2, 7, 'x') ON DUPLICATE KEY UPDATE c = c * 100, s = CONCAT(s, VALUES(s));
SELECT * FROM odku_mem ORDER BY id;
INSERT INTO odku_mem (id, c, s) VALUES (2, 7, 'x') ON DUPLICATE KEY UPDATE c = c + VALUES(c) - c + 1;
SELECT * FROM odku_mem ORDER BY id;
INSERT INTO odku_mem (id, c, s) VALUES (3, 30, 'y'), (3, 31, 'w') ON DUPLICATE KEY UPDATE c = c + VALUES(c);
SELECT * FROM odku_mem ORDER BY id;
INSERT INTO odku_mem (id, c, s) VALUES (1, 1, 'one'), (4, 4, 'four'), (1, 2, 'two') ON DUPLICATE KEY UPDATE s = VALUES(s);
SELECT * FROM odku_mem ORDER BY id;
INSERT INTO odku_mem SET id = 1, c = 9, s = 'set' ON DUPLICATE KEY UPDATE c = VALUES(c) + c;
SELECT * FROM odku_mem ORDER BY id;
INSERT INTO odku_mem (id, c, s) VALUES (5, NULL, NULL) ON DUPLICATE KEY UPDATE c = 1;
INSERT INTO odku_mem (id, c, s) VALUES (5, 3, 'n') ON DUPLICATE KEY UPDATE c = VALUES(c), s = VALUES(s);
SELECT * FROM odku_mem ORDER BY id;
INSERT INTO odku_mem (id, c, s) VALUES (5, NULL, 'nul') ON DUPLICATE KEY UPDATE c = NULL;
SELECT * FROM odku_mem ORDER BY id;
INSERT INTO odku_mem (id, c, s) VALUES (5, 8, NULL) ON DUPLICATE KEY UPDATE s = VALUES(s), c = IFNULL(c, 0) + 1;
SELECT * FROM odku_mem ORDER BY id;
INSERT INTO odku_mem (id, c, s) VALUES (5, 8, 'q') ON DUPLICATE KEY UPDATE c = CASE WHEN c > 5 THEN c - 5 ELSE c END;
SELECT * FROM odku_mem ORDER BY id;
INSERT INTO odku_mem (id, c, s) SELECT 6, 60, 'six' ON DUPLICATE KEY UPDATE c = c + 1;
INSERT INTO odku_mem (id, c, s) SELECT 6, 60, 'six' ON DUPLICATE KEY UPDATE c = c + 1;
SELECT * FROM odku_mem ORDER BY id;
START TRANSACTION;
INSERT INTO odku_mem (id, c, s) VALUES (6, 1, 'rolled') ON DUPLICATE KEY UPDATE c = c + 1000;
ROLLBACK;
SELECT * FROM odku_mem ORDER BY id;
SELECT * FROM odku_mem ORDER BY id;

-- Memory engine: composite primary key and primary key changes
CREATE TEMPORARY TABLE odku_mem_pk (a INT, b INT, v VARCHAR(10), PRIMARY KEY (a, b));
INSERT INTO odku_mem_pk (a, b, v) VALUES (1, 1, 'x') ON DUPLICATE KEY UPDATE v = 'dup';
INSERT INTO odku_mem_pk (a, b, v) VALUES (1, 1, 'y') ON DUPLICATE KEY UPDATE v = CONCAT(v, VALUES(v));
INSERT INTO odku_mem_pk (a, b, v) VALUES (1, 2, 'z') ON DUPLICATE KEY UPDATE v = 'dup';
SELECT * FROM odku_mem_pk ORDER BY a, b;
INSERT INTO odku_mem_pk (a, b, v) VALUES (1, 1, 'k') ON DUPLICATE KEY UPDATE b = 3;
SELECT * FROM odku_mem_pk ORDER BY a, b;
INSERT INTO odku_mem_pk (a, b, v) VALUES (1, 1, 'k') ON DUPLICATE KEY UPDATE b = 2;
SELECT * FROM odku_mem_pk ORDER BY a, b;
INSERT INTO odku_mem_pk (a, b, v) VALUES (1, 3, 'k') ON DUPLICATE KEY UPDATE a = a + 10;
SELECT * FROM odku_mem_pk ORDER BY a, b;

-- Memory engine: primary key change to an existing key
CREATE TEMPORARY TABLE odku_mem_pkchg (id INT PRIMARY KEY, v INT);
INSERT INTO odku_mem_pkchg (id, v) VALUES (1, 10), (2, 20);
SELECT * FROM odku_mem_pkchg ORDER BY id;
INSERT INTO odku_mem_pkchg (id, v) VALUES (1, 1) ON DUPLICATE KEY UPDATE id = 7;
SELECT * FROM odku_mem_pkchg ORDER BY id;


-- Memory engine: INSERT IGNORE whose ODKU assignment collides with a different row's unique index: MySQL skips the update and counts 1
CREATE TEMPORARY TABLE odku_u (id INT PRIMARY KEY, u INT UNIQUE, v INT DEFAULT 0);
INSERT INTO odku_u VALUES (1,10,0),(2,20,0);
INSERT IGNORE INTO odku_u VALUES (1,31,0) ON DUPLICATE KEY UPDATE u = 20;
SELECT ROW_COUNT() AS affected;
SELECT * FROM odku_u ORDER BY id;
INSERT IGNORE INTO odku_u VALUES (1,40,1),(3,30,2) ON DUPLICATE KEY UPDATE u = 20, v = VALUES(v);
SELECT ROW_COUNT() AS affected;
SELECT * FROM odku_u ORDER BY id;
INSERT IGNORE INTO odku_u VALUES (1,41,5),(3,31,6) ON DUPLICATE KEY UPDATE u = 99, v = VALUES(v);
SELECT ROW_COUNT() AS affected;
SELECT * FROM odku_u ORDER BY id;
INSERT IGNORE INTO odku_u VALUES (1,42,7) ON DUPLICATE KEY UPDATE u = 10, v = VALUES(v);
SELECT ROW_COUNT() AS affected;
SELECT * FROM odku_u ORDER BY id;

-- Memory engine: AUTO_INCREMENT with the ODKU collision-skip path. The skipped row's generated
-- id is consumed and never reported; LAST_INSERT_ID keeps its previous value when nothing inserts
CREATE TEMPORARY TABLE odku_ai (id INT AUTO_INCREMENT PRIMARY KEY, code INT UNIQUE, v INT);
INSERT INTO odku_ai (code, v) VALUES (10, 1), (20, 2);
SELECT LAST_INSERT_ID() AS lseed;
INSERT IGNORE INTO odku_ai (id, code, v) VALUES (1, 10, 5) ON DUPLICATE KEY UPDATE code = 20;
SELECT ROW_COUNT() AS rc_explicit, LAST_INSERT_ID() AS lid_explicit;
INSERT IGNORE INTO odku_ai (code, v) VALUES (10, 7) ON DUPLICATE KEY UPDATE code = 20;
SELECT ROW_COUNT() AS rc_generated, LAST_INSERT_ID() AS lid_generated;
SELECT id, code, v FROM odku_ai ORDER BY id;
INSERT INTO odku_ai (code, v) VALUES (99, 9);
SELECT LAST_INSERT_ID() AS probe_after_skip;
-- batch with a skip in the middle, also inserting fresh rows
INSERT IGNORE INTO odku_ai (code, v) VALUES (40, 4), (10, 8), (50, 6) ON DUPLICATE KEY UPDATE code = 20;
SELECT ROW_COUNT() AS rc_batch, LAST_INSERT_ID() AS lid_batch;
SELECT code, v FROM odku_ai ORDER BY code, v;
INSERT IGNORE INTO odku_ai (code, v) VALUES (10, 10), (70, 7) ON DUPLICATE KEY UPDATE code = 20;
SELECT ROW_COUNT() AS rc_skipfirst;
SELECT code, v FROM odku_ai ORDER BY code, v;
INSERT INTO odku_ai (code, v) VALUES (98, 8);
SELECT LAST_INSERT_ID() AS probe_total;

-- Memory engine: SELECT-sourced ODKU with a post-update unique collision honors IGNORE like VALUES
INSERT IGNORE INTO odku_u SELECT 1, 32, 8 ON DUPLICATE KEY UPDATE u = 20;
SELECT ROW_COUNT() AS affected;
SELECT * FROM odku_u ORDER BY id;
INSERT IGNORE INTO odku_u SELECT 1, 33, 8 ON DUPLICATE KEY UPDATE u = 99, v = VALUES(v);
SELECT ROW_COUNT() AS affected;
SELECT * FROM odku_u ORDER BY id;
