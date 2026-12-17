DROP DATABASE IF EXISTS zz_autotx_toggle;
CREATE DATABASE zz_autotx_toggle;
USE zz_autotx_toggle;
CREATE TEMPORARY TABLE t (id INT PRIMARY KEY, v INT);

SET autocommit = 0;
BEGIN;
INSERT INTO t (id, v) VALUES (1, 1);
SET autocommit = 1;
ROLLBACK;
SELECT id, v FROM t ORDER BY id;

SET autocommit = 0;
START TRANSACTION;
INSERT INTO t (id, v) VALUES (2, 2);
SET autocommit = 1;
INSERT INTO t (id, v) VALUES (3, 3);
ROLLBACK;
SELECT id, v FROM t ORDER BY id;

SET autocommit = 0;
INSERT INTO t (id, v) VALUES (4, 4);
SET autocommit = 1;
ROLLBACK;
SELECT id, v FROM t ORDER BY id;

SET autocommit = 0;
INSERT INTO t (id, v) VALUES (5, 5);
SET autocommit = 0;
ROLLBACK;
SELECT id, v FROM t ORDER BY id;
SELECT @@autocommit;

SET autocommit = 0;
BEGIN;
INSERT INTO t (id, v) VALUES (6, 6);
SET autocommit = OFF;
ROLLBACK;
SELECT id, v FROM t ORDER BY id;
SELECT @@autocommit;

SET autocommit = 0;
INSERT INTO t (id, v) VALUES (7, 7);
SET SESSION autocommit = 1;
ROLLBACK;
SELECT id, v FROM t ORDER BY id;

SET autocommit = 0;
INSERT INTO t (id, v) VALUES (8, 8);
SET @@autocommit = 1;
ROLLBACK;
SELECT id, v FROM t ORDER BY id;

SET autocommit = 0;
INSERT INTO t (id, v) VALUES (9, 9);
SET @@session.autocommit = 1;
ROLLBACK;
SELECT id, v FROM t ORDER BY id;

SET autocommit = 0;
INSERT INTO t (id, v) VALUES (10, 10);
SET autocommit = ON;
ROLLBACK;
SELECT id, v FROM t ORDER BY id;

SET autocommit = 0;
INSERT INTO t (id, v) VALUES (11, 11);
SET autocommit = TRUE;
ROLLBACK;
SELECT id, v FROM t ORDER BY id;

SET autocommit = 0;
INSERT INTO t (id, v) VALUES (12, 12);
SET @x = 5, autocommit = 1;
ROLLBACK;
SELECT id, v FROM t ORDER BY id;
SELECT @x, @@autocommit;

SET autocommit = 0;
INSERT INTO t (id, v) VALUES (13, 13);
SET autocommit = 1, @y = 6;
ROLLBACK;
SELECT id, v FROM t ORDER BY id;
SELECT @y, @@autocommit;

SET autocommit = 1;
DROP TEMPORARY TABLE IF EXISTS t;
DROP DATABASE zz_autotx_toggle;
